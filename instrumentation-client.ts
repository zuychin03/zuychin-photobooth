import { anySignal } from "./lib/abort-any";

// Next runs this file before the page starts.
AbortSignal.any ??= anySignal;
