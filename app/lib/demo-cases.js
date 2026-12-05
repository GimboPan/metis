export const initialMessages = [
  {
    "id": "saxondale_split",
    "po": "PO-26047",
    "provenance": "Reconstructed synthetic email from user screenshot; dates are ship dates, ETA unknown.",
    "text": "Subject: PO-26047 split confirmation\nWe confirm PO-26047 with a split shipment:\nSX-FR20 qty 200 will ship on 2026-06-19.\nSX-FR20 qty 150 will ship on 2026-07-03.\nUnit price GBP 28.00. Arrival dates are not provided.",
    "label": "Saxondale · 分批供货"
  },
  {
    "id": "helix_price",
    "po": "PO-26045",
    "provenance": "Reconstructed synthetic email from user screenshot; revised price USD 26.40; no new ETA supplied.",
    "text": "Subject: PO-26045 confirmation and revised price\nWe confirm PO-26045:\nHX-IR41 qty 400. Revised unit price USD 26.40 instead of USD 24.00.\nPlease accept the new price list.",
    "label": "Helix · 采购涨价"
  },
  {
    "id": "brightwater_delay",
    "po": "PO-26043",
    "provenance": "Reconstructed synthetic email from user screenshot; arrival moves from 2026-07-15 to 2026-08-10.",
    "text": "Subject: PO-26043 schedule revision\nPO-26043 is delayed.\nBW-TD100 qty 2 revised ETA Auckland 2026-08-10 instead of 2026-07-15.",
    "label": "Brightwater · 交期延误"
  }
];
export const followupMessages = [
  {
    "id": "saxondale_eta",
    "label": "Saxondale · 补充 ETA",
    "po": "PO-26047",
    "provenance": "本次新增的合成补充回复，仅用于演示。",
    "text": "Subject: PO-26047 arrival dates\nSX-FR20 qty 200 ETD 2026-06-19 ETA Auckland 2026-06-24\nSX-FR20 qty 150 ETD 2026-07-03 ETA Auckland 2026-07-08"
  },
  {
    "id": "helix_eta",
    "label": "Helix · 确认 ETA",
    "po": "PO-26045",
    "provenance": "本次新增的合成补充回复，仅用于演示。",
    "text": "Subject: PO-26045 delivery confirmation\nHX-IR41 qty 400 unit price USD 26.40 ETA Auckland 2026-06-30"
  }
];
