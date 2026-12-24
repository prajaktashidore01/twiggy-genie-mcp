"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ALLERGENS, CITIES, DIETS, api, setToken, type Profile } from "@/lib/api";

type Tab = "signin" | "signup";

export default function LoginPage() {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>("signin");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({
    email: "",
    password: "",
    name: "",
    address: "",
    city: "Bengaluru",
    diet: "veg" as Profile["diet"],
    allergens: [] as string[],
    budget: 500,
  });
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((f) => ({ ...f, [key]: value }));

  async function run(task: () => Promise<{ token: string }>) {
    setBusy(true);
    setError("");
    try {
      const { token } = await task();
      setToken(token);
      // Back to a group order link if that's where they came from.
      let next = "/";
      try {
        const saved = localStorage.getItem("twiggy.next");
        localStorage.removeItem("twiggy.next");
        if (saved && /^\/group\/[A-Z2-9]{4,12}$/i.test(saved)) next = saved;
      } catch {
        /* storage unavailable */
      }
      router.replace(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (tab === "signin") {
      run(() => api("/api/auth/login", { method: "POST", body: { email: form.email, password: form.password }, token: null }));
    } else {
      run(() => api("/api/auth/signup", { method: "POST", body: { ...form, budget: Number(form.budget) }, token: null }));
    }
  };

  const demo = () =>
    run(() =>
      api("/api/eval/token", {
        method: "POST",
        // demo_history: two past orders, so Genie can offer "your usual" straight away
        body: { diet: form.diet, allergens: form.allergens, city: form.city, budget: Number(form.budget) || 500, demo_history: true },
        token: null,
      }),
    );

  const profileFields = (
    <>
      <div className="grid-2">
        <label className="field">
          <span>City</span>
          <select className="input" value={form.city} onChange={(e) => set("city", e.target.value)}>
            {CITIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Diet</span>
          <select className="input" value={form.diet} onChange={(e) => set("diet", e.target.value as Profile["diet"])}>
            {DIETS.map((d) => (
              <option key={d.value} value={d.value}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
        <span>Allergies (dishes listed with these are blocked)</span>
        <div className="checks">
          {ALLERGENS.map((a) => (
            <label key={a.value}>
              <input
                type="checkbox"
                checked={form.allergens.includes(a.value)}
                onChange={(e) => set("allergens", e.target.checked ? [...form.allergens, a.value] : form.allergens.filter((x) => x !== a.value))}
              />
              {a.label}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="field">
        <span>Usual budget per order (₹)</span>
        <input className="input" type="number" min={50} step={1} value={form.budget} onChange={(e) => set("budget", Number(e.target.value))} />
      </label>
    </>
  );

  return (
    <div className="auth">
      <div className="auth-art">
        <p className="big">Dinner, ordered in a sentence.</p>
        <div className="sample" aria-hidden="true">
          <p>“Something spicy under ₹300 in 30 minutes. I&apos;m vegetarian, no peanuts.”</p>
          <p>Mysore Masala Dosa from Sweet Corner 85, ₹272, about 24 min. Shall I place it?</p>
        </div>
        <Link href="/break-it" className="auth-proof">
          Think you can trick it? Try to break it
        </Link>
      </div>

      <div className="auth-form">
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected={tab === "signin"} onClick={() => setTab("signin")}>
            Sign in
          </button>
          <button role="tab" aria-selected={tab === "signup"} onClick={() => setTab("signup")}>
            Create account
          </button>
        </div>

        <form onSubmit={submit} style={{ display: "grid", gap: "0.9rem" }}>
          {tab === "signup" && (
            <label className="field">
              <span>Name</span>
              <input className="input" value={form.name} onChange={(e) => set("name", e.target.value)} autoComplete="name" />
            </label>
          )}
          <label className="field">
            <span>Email</span>
            <input className="input" type="email" required value={form.email} onChange={(e) => set("email", e.target.value)} autoComplete="email" />
          </label>
          <label className="field">
            <span>Password{tab === "signup" ? " (8 characters or more)" : ""}</span>
            <input
              className="input"
              type="password"
              required
              minLength={tab === "signup" ? 8 : undefined}
              value={form.password}
              onChange={(e) => set("password", e.target.value)}
              autoComplete={tab === "signup" ? "new-password" : "current-password"}
            />
          </label>
          {tab === "signup" && (
            <>
              <label className="field">
                <span>Delivery address</span>
                <input className="input" value={form.address} onChange={(e) => set("address", e.target.value)} autoComplete="street-address" />
              </label>
              {profileFields}
            </>
          )}
          {error && <p className="error-text" role="alert">{error}</p>}
          <button className="btn btn-primary" type="submit" disabled={busy}>
            {busy ? "One moment…" : tab === "signin" ? "Sign in" : "Create account"}
          </button>
        </form>

        {tab === "signin" && (
          <>
            <div className="divider">or try it without an account</div>
            {profileFields}
            <button className="btn btn-quiet" onClick={demo} disabled={busy}>
              Start with this demo profile
            </button>
          </>
        )}
      </div>
    </div>
  );
}
