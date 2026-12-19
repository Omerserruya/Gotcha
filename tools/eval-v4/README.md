# v4 acceptance check

These are the nine mechanism classes that must be ZERO before v4 reaches prod (Omer, 2026-12-19). The classes are listed in `eval_v4.py`.

- Baseline: run on v3's week export. It must catch every line in `fixtures.tsv`.
  `python3 tools/eval-v4/eval_v4.py --messages all.jsonl --ids conv_ids_reviewed_487.txt --fixtures tools/eval-v4/fixtures.tsv --mode baseline`
- Gate: run on v4's shadow traces from audit_logs action `ai.v4.turn`, one `metadata->'trace'` per line. Exit 1 if any class is non-zero.
  `python3 tools/eval-v4/eval_v4.py --messages msgs.jsonl --v4 v4.jsonl --mode gate`
- Self-test: `python3 -m unittest tools/eval-v4/test_eval_v4.py`

Standard library only. Evidence is masked: any run of 7+ digits, and emails.
