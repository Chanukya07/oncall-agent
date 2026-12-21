import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "On-Call Agent: AI agents that take the page and fix production errors",
  description: "A repro agent reproduces a live crash in a sandbox, investigator subagents find the root cause in parallel, a fixer patches it and a verifier proves the fix.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
