"""Select one discovery charge from each of 100 cases in a private Joined Charges CSV."""
import csv
import json
import sys
from collections import Counter


def select(rows, target=100):
    size = min(85,len(rows))
    starts = [(i * (len(rows)-size)) // 26 for i in range(27)]
    seen = set()
    strata = Counter()
    selected = []
    while len(selected) < target:
        before = len(selected)
        for start in starts:
            options = [(j,r) for j,r in enumerate(rows[start:start+size],start)
                       if len(r)>=17 and r[1] and r[15] and r[16] and r[1] not in seen]
            if not options:
                continue
            def group(row):
                return row[6], row[9] or "missing"
            i,row = min(options,key=lambda x:(strata[group(x[1])],x[0]))
            selected.append(dict(row=i+2,r=row[:17]))
            seen.add(row[1])
            strata[group(row)] += 1
            if len(selected)==target:
                break
        if len(selected)==before:
            raise ValueError("Insufficient distinct cases in sampling windows")
    return selected


if __name__ == "__main__":
    with open(sys.argv[1],encoding="utf-8-sig",newline="") as source:
        reader=csv.reader(source)
        if next(reader)[:2] != ["Report Year","Case ID"]:
            raise ValueError("Expected Joined Charges CSV with header")
        rows=[r for r in reader if any(r)]
    print(json.dumps(select(rows)))
