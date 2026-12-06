"""Install hook for spar3d (gated). Run by harnessd as ``install.py <request.json>`` (daemon Python).

Fails first, with exactly what is missing, when Devon's steps are not done: the HF read token at
C:\\harness\\secrets\\hf_token and licence acceptance on https://huggingface.co/stabilityai/stable-point-aware-3d (checked live with the token).
Then: pinned clone, ``uv sync --frozen`` (py3.12, torch 2.5.1+cu124, prebuilt texture_baker/uv_unwrapper
wheels), import check of the extensions (if they fail: says whether MSVC is present), gated weights,
one online model construction on CPU to cache CLIP/DINOv2 weights, installed.json. Never works around gating.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "candidates", "_lib"))
import geninstall  # noqa: E402
import stab3d  # noqa: E402

COMMIT = "fdc311b16809e6a8adc2f5a3407ebb3db1a95bd1"

if __name__ == "__main__":
    geninstall.main("spar3d", lambda inst: stab3d.install("spar3d", COMMIT, inst))
