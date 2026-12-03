"""Reconcile selected joined-sheet charge lines against delivered Clerk DAT bytes.

Run server-side: python wood_extract_audit.py SAMPLE.json DAT_DIRECTORY
SAMPLE is an array of {row: spreadsheet row number, r: Joined Charges A:Q}.
Prints private JSONL for staging. No network, address or notification code.
"""
import json
import re
import sys
from datetime import datetime
from pathlib import Path


def canon(value):
    return " ".join(str(value or "").upper().split())


def date(value):
    if not value or not value.strip():
        return None
    for fmt in ("%Y%m%d", "%m-%d-%Y", "%m/%d/%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(value.strip(), fmt).date().isoformat()
        except ValueError:
            pass
    raise ValueError("unrecognized date")


def audit(sample, lines):
    r = sample["r"]
    case, filename, line = r[1], r[15], int(r[14])
    evidence = []
    result = dict(source_file=filename, message_id=r[16], source_line=line,
                  workbook_row=sample["row"], case_number=case, events=evidence)
    def compare(field, original, observed, equal=None):
        if equal is None:
            equal = canon(original) == canon(observed)
        status = "missing" if not observed else "source_only" if not original else "source_match" if equal else "discrepancy"
        evidence.append(dict(field=field, original=original, observed=observed, status=status))
    party = header = None
    for n, record in lines:
        if n > line:
            break
        if record[:20].strip() != case:
            continue
        tag = record[20:21]
        if tag == "1":
            header, party = record, None
        elif tag == "2":
            party = record
        if n != line:
            continue
        if (tag != "3" or len(record) != 176 or not header or len(header) != 62
                or not party or len(party) != 135):
            break
        last, first, middle, suffix = [party[i:i+25].strip() for i in (21,46,71,96)]
        name = last + (", " if first else "") + " ".join(filter(None,(first,middle,suffix)))
        # Do not include names or dates of birth in the audit output.
        if canon(name) != canon(r[2]) or not r[4] or date(party[121:129]) != date(r[4]):
            result["hold"] = "defendant identity requires review"
            return result
        compare("case_number", case, record[:20].strip())
        for field, idx, start, end in [
            ("charge_description",5,31,81),("reported_degree",6,126,176),
            ("reported_statute",7,21,31),("reported_charge_outcome",9,81,106)
        ]:
            compare(field,r[idx],record[start:end].strip())
        compare("reported_charge_outcome_date",date(r[10]),date(record[106:114]))
        compare("reported_case_termination_date",date(r[12]),date(header[54:62]))
        filing = date(header[21:29])
        compare("case_filing_date",None,filing)
        if date(r[11]) and date(r[11]) == filing:
            result["date_warning"] = "joined disposition equals source filing date; disposition needs journal evidence"
        return result
    result["hold"] = "source line or record layout mismatch"
    return result


def run(samples, directory):
    for filename in sorted({s["r"][15] for s in samples}):
        if not re.fullmatch(r"crex[0-9]+\.dat", filename, re.I):
            raise ValueError("invalid extract filename")
        path = directory / filename
        if path.exists():
            lines = list(enumerate(path.read_bytes().decode("latin1").splitlines(),1))
        else:
            # Indexed private pilot subset retaining original physical line numbers.
            lines = json.loads(path.with_suffix(".dat.json").read_text())
        for sample in (s for s in samples if s["r"][15] == filename):
            try:
                yield audit(sample,lines)
            except ValueError:
                r = sample["r"]
                yield dict(case_number=r[1],source_file=filename,message_id=r[16],
                           source_line=int(r[14]),workbook_row=sample["row"],events=[],
                           hold="invalid date or field format")


if __name__ == "__main__":
    for item in run(json.loads(Path(sys.argv[1]).read_text()), Path(sys.argv[2])):
        print(json.dumps(item,ensure_ascii=True))
