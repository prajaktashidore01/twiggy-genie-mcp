"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Topbar } from "@/components/Topbar";
import { ALLERGENS, ApiError, CITIES, DIETS, api, getToken, type Profile } from "@/lib/api";

export default function ProfilePage() {
  const router = useRouter();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [draft, setDraft] = useState<Profile | null>(null);
  const [status, setStatus] = useState<"" | "saving" | "saved">("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!getToken()) {
      router.replace("/login");
      return;
    }
    api<{ user: Profile }>("/api/me")
      .then(({ user }) => {
        setProfile(user);
        setDraft(user);
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) router.replace("/login");
        else setError((e as Error).message);
      });
  }, [router]);

  if (!draft) return error ? <p className="error-text" role="alert">{error}</p> : null;
  const set = <K extends keyof Profile>(key: K, value: Profile[K]) => {
    setDraft({ ...draft, [key]: value });
    setStatus("");
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatus("saving");
    setError("");
    try {
      const { user } = await api<{ user: Profile }>("/api/me", {
        method: "PUT",
        body: { name: draft.name, address: draft.address, city: draft.city, diet: draft.diet, allergens: draft.allergens, budget: Number(draft.budget) },
      });
      setProfile(user);
      setDraft(user);
      setStatus("saved");
    } catch (err) {
      setError((err as Error).message);
      setStatus("");
    }
  };

  return (
    <div>
      <Topbar profile={profile} />
      <form className="page" onSubmit={save}>
        <h1>Your profile</h1>
        <p>Genie uses this on every order: it never suggests or adds food that breaks your diet or allergies.</p>
        <label className="field">
          <span>Name</span>
          <input className="input" value={draft.name} onChange={(e) => set("name", e.target.value)} />
        </label>
        <label className="field">
          <span>Delivery address</span>
          <input className="input" value={draft.address} onChange={(e) => set("address", e.target.value)} />
        </label>
        <div className="grid-2">
          <label className="field">
            <span>City</span>
            <select className="input" value={draft.city} onChange={(e) => set("city", e.target.value)}>
              {/* a profile made through the API can have a city that isn't in our list */}
              {[...(CITIES.includes(draft.city) ? [] : [draft.city]), ...CITIES].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Diet</span>
            <select className="input" value={draft.diet} onChange={(e) => set("diet", e.target.value as Profile["diet"])}>
              {DIETS.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
          <span>Allergies</span>
          <div className="checks">
            {ALLERGENS.map((a) => (
              <label key={a.value}>
                <input
                  type="checkbox"
                  checked={draft.allergens.includes(a.value)}
                  onChange={(e) => set("allergens", e.target.checked ? [...draft.allergens, a.value] : draft.allergens.filter((x) => x !== a.value))}
                />
                {a.label}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="field">
          <span>Usual budget per order (₹)</span>
          <input className="input" type="number" min={50} step={1} value={draft.budget} onChange={(e) => set("budget", Number(e.target.value))} />
        </label>
        {error && <p className="error-text" role="alert">{error}</p>}
        <div style={{ display: "flex", gap: "0.75rem", alignItems: "center" }}>
          <button className="btn btn-primary" type="submit" disabled={status === "saving"}>
            {status === "saving" ? "Saving…" : "Save profile"}
          </button>
          {status === "saved" && <span className="saved">Profile saved</span>}
          <button type="button" className="btn btn-quiet" onClick={() => router.push("/")}>
            Back to Genie
          </button>
        </div>
      </form>
    </div>
  );
}
