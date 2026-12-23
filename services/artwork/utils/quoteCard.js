function esc(value) {
  return String(value ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
}
export function buildVerifiedQuoteCard({ quote, author } = {}) {
  if (typeof quote !== "string" || typeof author !== "string" || !quote.trim() || !author.trim() || quote.length > 460 || author.length > 100) {
    throw new Error("Verified quotation is unsuitable for original quote card");
  }
  const size = quote.length > 260 ? 42 : quote.length > 140 ? 52 : 68;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
*{box-sizing:border-box}html,body{margin:0;width:1080px;height:1080px;background:#071426;color:#f8fafc;font-family:Arial,Helvetica,sans-serif}
main{height:1080px;padding:92px;display:flex;flex-direction:column;background:linear-gradient(145deg,#071426,#10233d);border:22px solid #0b1929}
header{font-size:26px;letter-spacing:4px;text-transform:uppercase;color:#6ee7dc;font-weight:700}
blockquote{margin:48px 0 24px;padding-left:38px;border-left:9px solid #6ee7dc;font-family:Georgia,serif;font-size:${size}px;line-height:1.22;white-space:pre-wrap;overflow-wrap:anywhere}
cite{font-style:normal;font-size:34px;color:#fdba74;font-weight:700}footer{margin-top:auto;padding-top:30px;border-top:2px solid #416079;font-size:24px;color:#d1e4f1;letter-spacing:2px}
</style></head><body><main><header>AI · Monday reflection</header><blockquote>${esc(quote)}</blockquote><cite>— ${esc(author)}</cite>
<footer>Jonathan Harris · AI author &amp; podcast host</footer></main></body></html>`;
}
