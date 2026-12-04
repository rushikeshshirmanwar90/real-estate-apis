import type { Metadata } from "next";
import localFont from "next/font/local";
import { BodyClass } from "@/components/portal/body-class";
import "./portal.css";

// Bundled with the app (app/fonts), so no network is needed at build time
const geist = localFont({
  src: "../fonts/GeistVF.woff",
  variable: "--font-geist",
  weight: "100 900",
});

export const metadata: Metadata = {
  title: "Owner Portal · Xsite",
  description: "Sign in to manage your company and projects on Xsite.",
};

export default function PortalRootLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className={`portal-theme ${geist.className} ${geist.variable} min-h-screen antialiased`}>
      {/* Dialogs and menus render into <body>, so it carries the theme too */}
      <BodyClass className={`portal-theme ${geist.className} antialiased`} />
      {children}
    </div>
  );
}
