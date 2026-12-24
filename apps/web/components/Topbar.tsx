"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { allergenLabel, dietLabel, setToken, type Profile } from "@/lib/api";

export function Topbar({ profile }: { profile: Profile | null }) {
  const router = useRouter();
  return (
    <header className="topbar">
      <Link href="/" className="wordmark">
        Genie<small>by Twiggy</small>
      </Link>
      {profile && (
        <div className="chips" aria-label="Your profile">
          <span className="chip">{profile.city || "No city set"}</span>
          <span className="chip">{dietLabel(profile.diet)}</span>
          {profile.allergens.map((a) => (
            <span key={a} className="chip chip-alert">
              No {allergenLabel(a).toLowerCase()}
            </span>
          ))}
          <span className="chip">Budget ₹{profile.budget}</span>
        </div>
      )}
      <Link href="/break-it" className="link">
        Try to break it
      </Link>
      <Link href="/profile" className="link">
        Profile
      </Link>
      <button
        className="link"
        onClick={() => {
          setToken(null);
          router.replace("/login");
        }}
      >
        Sign out
      </button>
    </header>
  );
}
