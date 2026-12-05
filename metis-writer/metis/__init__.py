"""Metis Writer — one ring, end to end.

The single automated writer the graveyard (Virtual Voyage v1-v5) never had:
  supplier email  ->  extract  ->  DRAFT line-event  ->  human approves  ->  committed write
                                                   \-> never auto-commits
Every committed write carries provenance and is reversible. State lives in
SQLite (durable), never in a spreadsheet a human hand-edits.
"""
__all__ = ["store", "profiles", "extract", "timer", "intake", "emailfmt", "seed"]
