import Image from "next/image";

const POINTS = [
  { title: "Company profile", text: "Your name, logo and contact details, kept the same across Xsite." },
  { title: "Projects", text: "Every site with its buildings, team, progress and spending." },
  { title: "Secure by default", text: "Email-verified access for company owners and admins." },
];

/** Two-column frame for the portal's sign-in screens. */
export function AuthShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-screen bg-surface lg:grid-cols-[minmax(0,1.618fr)_minmax(0,1fr)]">
      <div className="flex flex-col px-phi-lg py-phi-lg sm:px-phi-xl">
        <div className="flex items-center gap-phi-2xs">
          <Image src="/images/xsite/logo.png" alt="" width={28} height={28} className="h-7 w-7 object-contain" priority />
          <span className="text-phi-heading font-semibold">Xsite</span>
        </div>

        <main className="flex flex-1 items-center justify-center py-phi-xl">
          <div className="w-full max-w-[22.5rem]">{children}</div>
        </main>

        <footer className="flex flex-wrap items-center justify-between gap-phi-2xs text-phi-label text-muted-foreground">
          <span>© {new Date().getFullYear()} Xsite</span>
          <span className="flex gap-phi-md">
            <a href="/privacy-policy" className="rounded hover:text-foreground">
              Privacy
            </a>
            <a href="/support" className="rounded hover:text-foreground">
              Support
            </a>
          </span>
        </footer>
      </div>

      {/* A fixed brand surface in both appearances, like a printed cover */}
      <aside className="relative hidden overflow-hidden bg-[hsl(205_45%_17%)] text-white lg:block">
        <div className="flex h-full flex-col justify-center px-phi-xl xl:px-phi-2xl">
          <p className="text-phi-label font-semibold uppercase tracking-[0.062em] text-[hsl(199_60%_74%)]">Owner portal</p>
          <h1 className="mt-phi-md max-w-[18ch] text-[2.291rem] font-semibold leading-[1.128] tracking-[-0.022em]">
            Your company and every site, in one place.
          </h1>
          <dl className="mt-phi-xl max-w-md divide-y divide-white/10 border-y border-white/10">
            {POINTS.map((p) => (
              <div key={p.title} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.618fr)] gap-phi-md py-phi-md text-phi-callout [line-height:1.5]">
                <dt className="font-semibold">{p.title}</dt>
                <dd className="text-white/70">{p.text}</dd>
              </div>
            ))}
          </dl>
        </div>
      </aside>
    </div>
  );
}
