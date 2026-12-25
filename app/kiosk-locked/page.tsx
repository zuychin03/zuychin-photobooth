import { LockKeyhole } from "lucide-react";

export const dynamic = "force-dynamic";
export const metadata = { title: "Shared device locked", robots: { index: false, follow: false }, referrer: "no-referrer" as const };
export default function KioskLockedPage() {
  return (
    <main className="booth-mode mx-auto flex min-h-[70dvh] w-full max-w-lg flex-1 items-center justify-center px-4 py-12">
      <section className="page-head panel flex w-full flex-col items-center gap-5 px-6 py-10 text-center sm:px-10 sm:py-12">
        <span className="flex size-16 items-center justify-center rounded-full bg-muted text-foreground">
          <LockKeyhole size={28} strokeWidth={2.25} aria-hidden />
        </span>
        <div>
          <h1 className="font-display text-3xl leading-tight">Shared device locked</h1>
          <p className="mx-auto mt-3 max-w-sm text-sm text-muted-foreground">
            Ask whoever set up this kiosk to reset it. It lost track of which page to show, so account pages and drafts stay hidden until then.
          </p>
        </div>
      </section>
    </main>
  );
}
