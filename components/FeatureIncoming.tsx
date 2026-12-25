import Link from "next/link";
import { Camera, CirclePause, Clock3 } from "lucide-react";

export function FeatureIncoming({ feature, recovery = false }: { feature?: string; recovery?: boolean }) {
  return <main className="mx-auto flex min-h-[70dvh] w-full max-w-xl flex-1 flex-col items-center justify-center px-4 py-12">
    <section className="page-head panel flex w-full flex-col items-center gap-5 px-6 py-10 text-center sm:px-10 sm:py-12">
      <span className="flex size-16 items-center justify-center rounded-full bg-muted text-foreground">{recovery ? <CirclePause size={30} strokeWidth={2.25} aria-hidden /> : <Clock3 size={30} strokeWidth={2.25} aria-hidden />}</span>
      <div>
        <h1 className="font-display text-3xl leading-tight sm:text-4xl">{recovery ? "Temporarily paused" : "Feature incoming"}</h1>
        {feature && <p className="mt-2 text-lg font-bold">{feature}</p>}
        {recovery && <p className="mx-auto mt-3 max-w-sm text-sm text-muted-foreground">You can still make a strip, open saved projects and download existing photos.</p>}
      </div>
      <Link href="/booth" className="btn btn-primary"><Camera size={18} aria-hidden /> Open solo booth</Link>
    </section>
  </main>;
}
