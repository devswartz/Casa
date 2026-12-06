"""Install hook for sf3d (gated). Run by harnessd as ``install.py <request.json>`` (daemon Python).

Fails first, with exactly what is missing, when Devon's steps are not done: the HF read token at
C:\\harness\\secrets\\hf_token and licence acceptance on https://huggingface.co/stabilityai/stable-fast-3d (checked live with the token).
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

COMMIT = "ff21fc491b4dc5314bf6734c7c0dabd86b5f5bb2"

if __name__ == "__main__":
    geninstall.main("sf3d", lambda inst: stab3d.install("sf3d", COMMIT, inst))
