"""Benchmark the mouth decoder: batching, thread counts, float32 vs bfloat16.

    python scripts/bench_frames.py

The decoder (net_decode.pt, 384x384 mouth patch) dominates frame time on CPU.
Batching matters because the reference frame can be held constant when the
background does not sway.
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import numpy as np
import torch

from app.avatar import LiteAvatarEngine


def params_tensor(eng, batch: int, idx: int = 0) -> torch.Tensor:
    p = eng.neutral_params
    vals = [p[k] for k in sorted(p, key=int)]
    return torch.from_numpy(np.tile(np.asarray(vals, dtype=np.float32), (batch, 1)))


def measure(fn, repeat: int = 2) -> float:
    fn()
    t0 = time.time()
    for _ in range(repeat):
        fn()
    return (time.time() - t0) / repeat


def main() -> None:
    eng = LiteAvatarEngine(torch_threads=8)
    av = eng._av
    ref = av.ref_img_list[0]
    gen = av.generator

    print("\n-- batch scaling (fixed ref frame) --")
    for threads in (4, 8):
        torch.set_num_threads(threads)
        print(f"  threads={threads}")
        for bs in (1, 2, 4, 8, 16):
            p = params_tensor(eng, bs)
            with torch.inference_mode():
                dt = measure(lambda: gen(ref, p))
            print(f"    batch={bs:<3} {dt * 1000:7.1f} ms  -> {dt / bs * 1000:6.1f} ms/frame")

    print("\n-- inference_mode vs grad --")
    torch.set_num_threads(8)
    p8 = params_tensor(eng, 8)
    dt1 = measure(lambda: gen(ref, p8))
    with torch.inference_mode():
        dt2 = measure(lambda: gen(ref, p8))
    print(f"    grad on        {dt1 / 8 * 1000:6.1f} ms/frame")
    print(f"    inference_mode {dt2 / 8 * 1000:6.1f} ms/frame")

    print("\n-- jit freeze --")
    try:
        with torch.inference_mode():
            frozen = torch.jit.freeze(gen)
            dt3 = measure(lambda: frozen(ref, p8))
        print(f"    frozen         {dt3 / 8 * 1000:6.1f} ms/frame")
    except Exception as exc:  # noqa: BLE001
        print(f"    freeze failed: {type(exc).__name__}: {exc}")


if __name__ == "__main__":
    main()
