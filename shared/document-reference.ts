// References can be printed, searched and audited long after a year closes.
// Only ticket children and package submissions acquire a numeric suffix.
const legacy = String.raw`(?:PR|DFT|MT|OPR|CNT|DPB|PB|TRF|TRB|RCV|DLV|RTN|IMP|ADJ|LOT|WIS|DO|PRJ|EXT-(?:HND|RET|OUT))-\d{4}-[A-Z0-9]+(?:-[A-Z0-9]+)*`;
const annual = String.raw`(?:(?:PR|DFT|PM|OPR|CNT|DPB|TRF|TRB|RCV|DLV|RTN|IMP|ADJ|LOT|WIS|DO|PRJ|EXT-(?:HND|RET|OUT))-\d{2}-\d{3,10}|(?:MT|PB)-\d{2}-\d{3,10}(?:-\d+)?|D\d{2,10}-\d{2}-\d{3,10})`;
export const annualReference = new RegExp("^" + annual + "$");
export const usageReference = new RegExp("^(?:" + legacy + "|" + annual + ")$", "i");
export const referenceInText = new RegExp("\\b(?:" + legacy + "|" + annual + ")\\b(?!-[A-Z0-9])", "i");
