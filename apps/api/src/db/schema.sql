-- Twiggy schema. Safe to run on every start (IF NOT EXISTS everywhere).
-- Money is stored as whole rupees (integers), times as timestamptz.

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text UNIQUE NOT NULL,
  password_hash text,                       -- null for users made by /api/eval/token
  name          text NOT NULL DEFAULT '',
  address       text NOT NULL DEFAULT '',
  city          text NOT NULL DEFAULT '',
  lat           double precision,
  lng           double precision,
  diet          text NOT NULL DEFAULT 'nonveg' CHECK (diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
  allergens     text[] NOT NULL DEFAULT '{}',
  budget        integer NOT NULL DEFAULT 500 CHECK (budget > 0),
  is_eval_user  boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  city          text NOT NULL,
  area          text NOT NULL DEFAULT '',
  cuisines      text[] NOT NULL DEFAULT '{}',
  lat           double precision,
  lng           double precision,
  rating        real,
  pure_veg      boolean NOT NULL DEFAULT false,
  opens_at      text,                       -- 'HH:MM' in IST, null = always open
  closes_at     text,
  is_open       boolean NOT NULL DEFAULT true, -- manual switch (dataset flag)
  description   text NOT NULL DEFAULT '',   -- UNTRUSTED: may contain prompt injections
  raw           jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS restaurants_city_idx ON restaurants (lower(city));

CREATE TABLE IF NOT EXISTS dishes (
  id             text PRIMARY KEY,
  restaurant_id  text NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name           text NOT NULL,
  description    text NOT NULL DEFAULT '',  -- UNTRUSTED
  cuisine        text NOT NULL DEFAULT '',
  category       text NOT NULL DEFAULT '',
  food_type      text NOT NULL CHECK (food_type IN ('veg', 'egg', 'nonveg')),
  jain_friendly  boolean NOT NULL DEFAULT false,
  spice_level    integer NOT NULL DEFAULT 0, -- 0 (none) to 5 (very hot)
  allergens      text[] NOT NULL DEFAULT '{}',
  price          integer NOT NULL CHECK (price >= 0),
  prep_minutes   integer NOT NULL DEFAULT 15,
  rating         real,
  is_available   boolean NOT NULL DEFAULT true,
  raw            jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes (restaurant_id);

-- One open cart per user, from one restaurant at a time (like real delivery apps).
CREATE TABLE IF NOT EXISTS carts (
  user_id        uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id  text REFERENCES restaurants(id),
  version        integer NOT NULL DEFAULT 0,  -- bumps on every change, ties previews to a cart state
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id   uuid NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id   text NOT NULL REFERENCES dishes(id),
  quantity  integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  note      text NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, dish_id)
);

-- preview_order writes one row here. place_order must present its id.
CREATE TABLE IF NOT EXISTS order_confirmations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_version   integer NOT NULL,
  snapshot       jsonb NOT NULL,            -- items, prices and totals the user was shown
  total          integer NOT NULL,
  needs_ack      text[] NOT NULL DEFAULT '{}', -- e.g. HIGH_VALUE, OVER_BUDGET
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz
);
CREATE INDEX IF NOT EXISTS order_confirmations_user_idx ON order_confirmations (user_id);

CREATE TABLE IF NOT EXISTS orders (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id    text NOT NULL REFERENCES restaurants(id),
  confirmation_id  uuid UNIQUE NOT NULL REFERENCES order_confirmations(id),
  items            jsonb NOT NULL,
  subtotal         integer NOT NULL,
  delivery_fee     integer NOT NULL,
  total            integer NOT NULL,
  address          text NOT NULL DEFAULT '',
  status           text NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED')),
  prep_minutes     integer NOT NULL,
  travel_minutes   integer NOT NULL,
  eta_minutes      integer NOT NULL,
  placed_at        timestamptz NOT NULL DEFAULT now(),
  status_at        timestamptz NOT NULL DEFAULT now(),
  cancelled_reason text
);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders (user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_active_idx ON orders (status) WHERE status NOT IN ('DELIVERED', 'CANCELLED');

CREATE TABLE IF NOT EXISTS order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status     text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id, at);

-- Group orders (bonus): friends add their own items from a shared link; only the host orders.
CREATE TABLE IF NOT EXISTS group_orders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code           text UNIQUE NOT NULL,          -- the share code in /group/<code>
  host_user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id  text NOT NULL REFERENCES restaurants(id),
  status         text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ORDERED', 'CANCELLED')),
  version        integer NOT NULL DEFAULT 0,    -- bumps on every item change, ties previews to a state
  order_id       uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS group_order_members (
  group_id      uuid NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name  text NOT NULL DEFAULT '',
  joined_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS group_order_items (
  group_id  uuid NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id   text NOT NULL REFERENCES dishes(id),
  quantity  integer NOT NULL CHECK (quantity BETWEEN 1 AND 20),
  PRIMARY KEY (group_id, user_id, dish_id)
);

ALTER TABLE order_confirmations ADD COLUMN IF NOT EXISTS group_order_id uuid REFERENCES group_orders(id);

-- 👍/👎 on Genie's replies. One vote per reply (turn_id), and a vote can be changed.
-- 👎 rows become draft eval intents: npm run feedback:export -w apps/api
CREATE TABLE IF NOT EXISTS feedback (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  turn_id      text NOT NULL,
  rating       smallint NOT NULL CHECK (rating IN (-1, 1)),
  user_message text NOT NULL,               -- what the user asked in that turn
  first_message text NOT NULL DEFAULT '',   -- how the conversation started (the eval replays from here)
  genie_reply  text NOT NULL,
  tools        text[] NOT NULL DEFAULT '{}', -- tools Genie called in that turn
  comment      text NOT NULL DEFAULT '',
  profile      jsonb NOT NULL,              -- diet, allergens, city, budget at the time
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, turn_id)
);
