#!/usr/bin/env node
/*
 * Classroom Manager — 作業訂正圖卡匯出測試（v2.104 起；v2.105 每人列出自己的作業；v2.107 直接下載 PDF，僅供開發，網站不載入）。
 *
 * 執行（於網站根目錄）：node tests/correction-cards.test.js
 *   - SITE_DIR=<網站資料夾>：受測網站，預設為本檔上一層。
 *   - KEEP_CARDS=<資料夾>：保留下載的 PDF。
 * 全部使用虛構資料；127.0.0.1 隨機埠獨立伺服器；每個情境使用全新的瀏覽器設定檔。
 */
"use strict";
const http = require("http"), fs = require("fs"), os = require("os"), path = require("path");
const { chromium } = require("playwright");

const ROOT = path.resolve(__dirname, "..");
const SITE_DIR = path.resolve(process.env.SITE_DIR || ROOT);
const OUT = process.env.KEEP_CARDS ? path.resolve(process.env.KEEP_CARDS) : fs.mkdtempSync(path.join(os.tmpdir(), "hm-cards-"));
fs.mkdirSync(OUT, {recursive:true});
const KEY = "homeworkTrackerDataV2";

const results = [];
function check(name, ok, detail){
  results.push(!!ok);
  console.log(`${ok?"PASS":"FAIL"}  ${name}${!ok&&detail!==undefined?`\n      ${JSON.stringify(detail).slice(0,1500)}`:""}`);
}

/* ---------- PDF 檢查 ---------- */
const { spawnSync } = require("child_process");
function inspectPdf(file){
  const buf = fs.readFileSync(file), txt = buf.toString("latin1");
  const pages = (txt.match(/\/Type \/Page\b(?!s)/g)||[]).length;
  const boxes = [...txt.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)].map(m=>[+m[1],+m[2]]);
  const info = spawnSync("pdfinfo", [file], {encoding:"utf8"});
  return { header: txt.startsWith("%PDF-1."), eof: /%%EOF\s*$/.test(txt), pages, a4: boxes.length===pages && boxes.every(([w,h])=>Math.abs(w-595.28)<0.5&&Math.abs(h-841.89)<0.5),
    pdfinfo: info.status===0 ? {ok:true, pages:+((/Pages:\s+(\d+)/.exec(info.stdout)||[])[1])} : (info.error ? {ok:null} : {ok:false, err:info.stderr}), size: buf.length };
}
const pdfOk = (r,pages)=>r && r.header && r.eof && r.pages===pages && r.a4 && (r.pdfinfo.ok===null || (r.pdfinfo.ok && r.pdfinfo.pages===pages));

/* ---------- 虛構資料 ---------- */
// 12 位學生、12 項作業（日期 2099-09-01 … 09-12；用未來日期，避免網站把逾期未交的紀錄自動改為缺交）；作業小組 3 組＋未分組；課堂小組 2 組
function seed(){
  const students = Array.from({length:12},(_,i)=>({id:`s${i+1}`,number:i+1,name:i===4?`虛構<學生>&5`:`虛構學生${i+1}`,tags:[]}));
  const assignments = Array.from({length:12},(_,i)=>({id:`a${i+1}`,title:i===2?`虛構作業3 <訂正>&"引號"`:`虛構作業${i+1}`,date:`2099-09-${String(i+1).padStart(2,"0")}`}));
  const records = [];
  const put = (a,s,status,note="")=>records.push({assignmentId:`a${a}`,studentId:`s${s}`,status,note});
  // s1：12 項全部待訂正（測試最多 12 項的排版）
  for(let a=1;a<=12;a++) put(a,1,"correction",a===1?"虛構備註：第 3 題":"");
  // s2：a1、a12 待訂正；a6 缺交
  put(1,2,"correction"); put(12,2,"correction"); put(6,2,"missing");
  // s3：只有缺交（預設不產生圖卡）
  put(10,3,"missing");
  // s4～s11：各有一項待訂正 a(4..11)
  for(let s=4;s<=11;s++) put(s,s,"correction");
  // s12：全部完成（不產生圖卡）
  for(let a=1;a<=12;a++) put(a,12,"completed");
  // 已刪除學生的紀錄（不可產生圖卡）
  put(12,"gone","correction");
  return {version:2,classes:[{id:"cCards",name:"虛構訂正測試班",createdAt:"2026-01-01T00:00:00.000Z",data:{
    class:{name:"虛構訂正測試班"},students,assignments,records,subjects:[],gradeItems:[],scores:{},settings:{},
    assignmentGroups:[{id:"ag1",name:"虛構甲組",studentIds:["s1","s2","s4"]},{id:"ag2",name:"虛構乙組",studentIds:["s5","s6","s7"]},{id:"ag3",name:"虛構丙組",studentIds:["s8","s9"]}],
    groups:[{id:"g1",name:"課堂一組",studentIds:["s1","s5","s9"]},{id:"g2",name:"課堂二組",studentIds:["s2","s6"]}]
  }}]};
}

function startServer(root){
  const TYPES = {".html":"text/html; charset=utf-8",".js":"text/javascript; charset=utf-8",".css":"text/css; charset=utf-8"};
  const server = http.createServer((req,res)=>{ const rel=decodeURIComponent(new URL(req.url,"http://x").pathname).replace(/^\/+/,"")||"index.html";
    if(!["index.html","app.js","style.css"].includes(rel)){ res.writeHead(404); return res.end(); }
    res.writeHead(200,{"Content-Type":TYPES[path.extname(rel)]}); fs.createReadStream(path.join(root,rel)).pipe(res); });
  return new Promise(r=>server.listen(0,"127.0.0.1",()=>r(server)));
}

async function run(){
  const server = await startServer(SITE_DIR), base = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  try{
    async function open(){
      const ctx = await browser.newContext({acceptDownloads:true, viewport:{width:1100,height:900}});
      const p = await ctx.newPage(); const errs=[]; p.on("pageerror",e=>errs.push(e.message));
      await p.goto(base);
      await p.evaluate(([k,s])=>{ localStorage.clear(); localStorage.setItem(k,s); },[KEY,JSON.stringify(seed())]);
      await p.reload();
      await p.evaluate(()=>{ enterClass("cCards"); setPage("assignments"); });
      await p.evaluate(async()=>{ try{ await __commitTail; }catch(e){} });
      const snap = ()=>p.evaluate(k=>({ls:localStorage.getItem(k),mem:JSON.stringify(store)}),KEY);
      return {ctx,p,errs,before:await snap(),snap};
    }
    const checkedIds = p=>p.$$eval("[data-cc-assignment]:checked",els=>els.map(e=>e.dataset.ccAssignment));
    // 按「下載 PDF」：攔截下載並檢查 PDF（頁數、A4、可被 pdfinfo 讀取）；結果存在 lastPdf
    let lastPdf=null, pdfSeq=0;
    async function generate(p){
      await p.evaluate(()=>{ if(window.__ccSpy) return; window.__ccSpy=true; const click=HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click=function(){ if(this.download) window.__lastDownloadName=this.download; return click.call(this); }; });
      const [dl] = await Promise.all([p.waitForEvent("download"), p.click("#ccExportBtn")]);
      const file = path.join(OUT, `${String(++pdfSeq).padStart(2,"0")}.pdf`); await dl.saveAs(file);
      lastPdf = inspectPdf(file); lastPdf.name = await p.evaluate(()=>window.__lastDownloadName);
      return p;
    }
    const closePreview = async ()=>{};
    // 圖卡內容（與畫進 PDF 的資料相同：correctionCardBuildCards / correctionCardPages），以及每張卡是否放得下
    const cardsOf = p=>p.evaluate(()=>{
      const o=correctionCardOptions, cls=String(data.class?.name||""), cards=correctionCardBuildCards(), fit=correctionCardFitReport(cards);
      const label={correction:"待訂正",missing:"缺交"};
      const view=c=>{ const i=cards.indexOf(c), n=c.items.length; return {
        no:String(c.student.number).padStart(2,"0"), name:c.student.name, meta:`${cls}${c.group?` · ${c.group.name}`:""}`,
        total:c.more?`共 ${c.total} 項，列出 ${n} 項`:`共 ${n} 項`, more:c.more?`另有 ${c.more} 項未列出`:"",
        items:c.items.map(x=>x.a.title), notes:o.showNote?c.items.filter(x=>x.r.note).map(x=>x.r.note):[],
        st:o.includeMissing?c.items.map(x=>label[x.r.status]):[], sign:o.signature, overflow:!fit[i].fits, level:fit[i].level }; };
      return correctionCardPages(cards).map(pg=>pg.map(view));
    });
    const cardBy = (cards,no)=>cards.find(c=>c.no===no);
    /* [1] 預設：每位學生列出自己需要處理的作業（待訂正＋缺交），每人最多 5 項，優先列出較早的 */
    {
      const {ctx,p,errs,before,snap} = await open();
      check("[1] 作業頁有「列印訂正圖卡」按鈕", await p.isVisible("#correctionCardBtn"));
      await p.click("#correctionCardBtn");
      check("[1] 開啟匯出視窗", (await p.textContent("#modalTitle"))==="匯出作業訂正圖卡");
      const all = await p.$$eval("[data-cc-assignment]",els=>els.map(e=>e.dataset.ccAssignment));
      check("[1] 作業清單列出有學生需要處理的作業（12 項，新到舊）", JSON.stringify(all)===JSON.stringify(["a12","a11","a10","a9","a8","a7","a6","a5","a4","a3","a2","a1"]), all);
      check("[1] 預設全部包含，沒有停用的項目", (await checkedIds(p)).length===12 && (await p.$$eval("[data-cc-assignment]:disabled",e=>e.length))===0);
      check("[1] 顯示「包含 12 / 12 項」", (await p.textContent("#ccSelectedInfo"))==="包含 12 / 12 項");
      const counts = await p.$$eval(".cc-count",els=>els.map(e=>e.textContent));
      check("[1] 人數含缺交、不含已刪除學生（a12：2 人；a10：01 待訂正、03 缺交、10 待訂正共 3 人）", counts[0]==="2 人" && counts[2]==="3 人", counts);
      const info = await p.textContent("#ccPreviewInfo");
      check("[1] 預覽：11 張、3 頁，並提示 1 位學生超過每人 5 項", info.includes("11 張") && info.includes("3 頁") && info.includes("1 位學生超過每人 5 項"), info);
      const popup = await generate(p);
      const sheets = await cardsOf(popup), c = sheets.flat();
      check("[1] 每位有待處理作業的學生各一張（12 號全部完成，不產生）", JSON.stringify(c.map(x=>x.no))===JSON.stringify(["01","02","03","04","05","06","07","08","09","10","11"]), c.map(x=>x.no));
      check("[1] 每頁 4 張（4、4、3）", JSON.stringify(sheets.map(s=>s.length))===JSON.stringify([4,4,3]));
      const s1 = cardBy(c,"01");
      check("[1] 01 號（12 項）列出最早的 5 項", JSON.stringify(s1.items)===JSON.stringify(["虛構作業1","虛構作業2",'虛構作業3 <訂正>&"引號"',"虛構作業4","虛構作業5"]), s1.items);
      check("[1] 01 號卡上註明「共 12 項，列出 5 項」與「另有 7 項未列出」", s1.total==="共 12 項，列出 5 項" && /另有 7 項未列出/.test(s1.more), {total:s1.total, more:s1.more});
      const s2 = cardBy(c,"02");
      check("[1] 02 號列出自己的 3 項，並標示待訂正／缺交", JSON.stringify(s2.items)===JSON.stringify(["虛構作業1","虛構作業6","虛構作業12"]) && JSON.stringify(s2.st)===JSON.stringify(["待訂正","缺交","待訂正"]) && s2.total==="共 3 項" && !s2.more, s2);
      check("[1] 03 號只有缺交也列出", JSON.stringify(cardBy(c,"03").items)===JSON.stringify(["虛構作業10"]));
      check("[1] 其他學生只列自己的作業（04 號只有作業4、11 號只有作業11）", JSON.stringify(cardBy(c,"04").items)===JSON.stringify(["虛構作業4"]) && JSON.stringify(cardBy(c,"11").items)===JSON.stringify(["虛構作業11"]));
      check("[1] 顯示備註；預設沒有簽名欄；卡片顯示班名", JSON.stringify(s1.notes)===JSON.stringify(["虛構備註：第 3 題"]) && c.every(x=>!x.sign) && s1.meta.includes("虛構訂正測試班"));
      check("[1] 姓名中的 <>& 以文字顯示", cardBy(c,"05").name==="虛構<學生>&5");
      fs.copyFileSync(path.join(OUT,`${String(pdfSeq).padStart(2,"0")}.pdf`), path.join(OUT,"範例-預設.pdf"));
      check("[1] 按鈕為「下載 PDF」", (await p.textContent("#ccExportBtn"))==="下載 PDF");
      check("[1] 直接下載 PDF：3 頁 A4，檔案結構正確（pdfinfo 可讀取）", pdfOk(lastPdf,3), lastPdf);
      check("[1] 不開新視窗、不叫出列印畫面", (await p.context().pages()).length===1);
      check("[1] 檔名含班名與日期", /^作業訂正圖卡-虛構訂正測試班-\d{4}-\d{2}-\d{2}\.pdf$/.test(lastPdf.name||""), lastPdf.name);
      check("[1] 所有卡片都放得下", c.every(x=>!x.overflow));
      check("[1] 下載後匯出視窗仍在，可繼續調整", await p.isVisible("#ccExportBtn"));
      check("[1] 匯出前後 localStorage 與記憶體資料完全相同", JSON.stringify(await snap())===JSON.stringify(before));
      check("[1] 沒有頁面錯誤", errs.length===0, errs);
      await ctx.close();
    }

    /* [2] 每人上限與優先順序 */
    {
      const {ctx,p,errs} = await open();
      await p.click("#correctionCardBtn");
      await p.fill("#ccMax","99"); await p.dispatchEvent("#ccMax","change");
      check("[2] 上限超過 12 時限制為 12", (await p.inputValue("#ccMax"))==="12");
      await p.fill("#ccMax","0"); await p.dispatchEvent("#ccMax","change");
      check("[2] 上限小於 1 時限制為 1", (await p.inputValue("#ccMax"))==="1");
      let popup = await generate(p);
      let c = (await cardsOf(popup)).flat();
      check("[2] 每人 1 項：01 號只列作業1，02 號只列作業1，另有 2 項", JSON.stringify(cardBy(c,"01").items)===JSON.stringify(["虛構作業1"]) && JSON.stringify(cardBy(c,"02").items)===JSON.stringify(["虛構作業1"]) && /另有 2 項/.test(cardBy(c,"02").more));
      await closePreview(popup);
      await p.fill("#ccMax","5"); await p.dispatchEvent("#ccMax","change");
      await p.selectOption("#ccOrder","newest");
      popup = await generate(p);
      c = (await cardsOf(popup)).flat();
      check("[2] 優先列出較新的：01 號列作業8～12（卡上仍由舊到新）", JSON.stringify(cardBy(c,"01").items)===JSON.stringify(["虛構作業8","虛構作業9","虛構作業10","虛構作業11","虛構作業12"]), cardBy(c,"01").items);
      await closePreview(popup);
      check("[2] 沒有頁面錯誤", errs.length===0, errs);
      await ctx.close();
    }

    /* [3] 篩選：不列缺交、排除作業、全部取消／全選 */
    {
      const {ctx,p,errs,before,snap} = await open();
      await p.click("#correctionCardBtn");
      await p.uncheck("#ccIncludeMissing");
      let popup = await generate(p);
      let c = (await cardsOf(popup)).flat();
      check("[3] 取消「列出缺交」：03 號（只有缺交）不產生；02 號只剩待訂正 2 項；不顯示狀態標籤", !cardBy(c,"03") && JSON.stringify(cardBy(c,"02").items)===JSON.stringify(["虛構作業1","虛構作業12"]) && c.every(x=>!x.st.length), c.map(x=>x.no));
      await closePreview(popup);
      await p.uncheck('[data-cc-assignment="a1"]'); await p.uncheck('[data-cc-assignment="a4"]');
      check("[3] 排除 2 項後顯示「包含 10 / 12 項」", (await p.textContent("#ccSelectedInfo"))==="包含 10 / 12 項");
      popup = await generate(p);
      c = (await cardsOf(popup)).flat();
      check("[3] 排除作業1、作業4：02 號只剩作業12；04 號（只有作業4）不產生；01 號從作業2 開始", JSON.stringify(cardBy(c,"02").items)===JSON.stringify(["虛構作業12"]) && !cardBy(c,"04") && cardBy(c,"01").items[0]==="虛構作業2", c.map(x=>[x.no,x.items[0]]));
      await closePreview(popup);
      await p.click('[data-cc-quick="clear"]');
      check("[3] 全部取消：不能產生", (await checkedIds(p)).length===0 && await p.isDisabled("#ccExportBtn"));
      await p.click('[data-cc-quick="all"]');
      check("[3] 全選：12 項全部包含", (await checkedIds(p)).length===12 && !(await p.isDisabled("#ccExportBtn")));
      check("[3] 匯出前後資料完全相同", JSON.stringify(await snap())===JSON.stringify(before));
      check("[3] 沒有頁面錯誤", errs.length===0, errs);
      await ctx.close();
    }

    /* [4] 每人 12 項＋簽名欄：版面不溢出；PDF 為 A4 */
    {
      const {ctx,p,errs,before,snap} = await open();
      await p.click("#correctionCardBtn");
      await p.check("#ccSignature");
      await p.fill("#ccMax","12"); await p.dispatchEvent("#ccMax","change");
      const popup = await generate(p);
      const c = (await cardsOf(popup)).flat();
      check("[4] 01 號 12 項全部列出，沒有「另有」提示", cardBy(c,"01").items.length===12 && !cardBy(c,"01").more);
      check("[4] 簽名欄出現在每張卡", c.every(x=>x.sign));
      check("[4] 所有卡片內容沒有超出卡片範圍（含 12 項＋簽名欄）", c.every(x=>!x.overflow), c.filter(x=>x.overflow).map(x=>x.no));
      check("[4] 01 號（12 項＋簽名欄）改用較緊密的字級", cardBy(c,"01").level>0, cardBy(c,"01").level);
      check("[4] PDF 3 頁 A4，檔案結構正確（pdfinfo 可讀取）", pdfOk(lastPdf,3), lastPdf);
      fs.copyFileSync(path.join(OUT,`${String(pdfSeq).padStart(2,"0")}.pdf`), path.join(OUT,"範例-每人12項-簽名.pdf"));
      await closePreview(popup);
      check("[4] 匯出前後資料完全相同", JSON.stringify(await snap())===JSON.stringify(before));
      check("[4] 沒有頁面錯誤", errs.length===0, errs);
      await ctx.close();
    }

    /* [5] 依作業小組、每組新頁、只印部分小組、依課堂小組 */
    {
      const {ctx,p,errs,before,snap} = await open();
      await p.click("#correctionCardBtn");
      const opts = await p.$$eval("#ccGrouping option",o=>o.map(x=>x.value));
      check("[5] 排列方式提供：座號、作業小組、課堂小組", JSON.stringify(opts)===JSON.stringify(["none","assignment","class"]), opts);
      await p.selectOption("#ccGrouping","assignment");
      const groups = await p.$$eval("[data-cc-group]",e=>e.map(x=>x.dataset.ccGroup));
      check("[5] 小組清單：甲、乙、丙、未分組", JSON.stringify(groups)===JSON.stringify(["ag1","ag2","ag3","__ungrouped"]), groups);
      let popup = await generate(p);
      const layout = (await cardsOf(popup)).map(s=>s.map(c=>`${c.no}@${c.meta.split(" · ")[1]}`));
      check("[5] 每組新頁時 PDF 為 4 頁", pdfOk(lastPdf,4), lastPdf.pages);
      check("[5] 每組從新的一頁開始，組內依座號", JSON.stringify(layout)===JSON.stringify([["01@虛構甲組","02@虛構甲組","04@虛構甲組"],["05@虛構乙組","06@虛構乙組","07@虛構乙組"],["08@虛構丙組","09@虛構丙組"],["03@未分組","10@未分組","11@未分組"]]), layout);
      await closePreview(popup);
      await p.uncheck("#ccNewPage");
      popup = await generate(p);
      const counts = (await cardsOf(popup)).map(pg=>pg.length);
      check("[5] 取消「每組新頁」：連續排列（4、4、3），PDF 3 頁", JSON.stringify(counts)===JSON.stringify([4,4,3]) && pdfOk(lastPdf,3), {counts, pages:lastPdf.pages});
      await closePreview(popup);
      await p.check("#ccNewPage");
      await p.uncheck('[data-cc-group="ag1"]'); await p.uncheck('[data-cc-group="__ungrouped"]');
      popup = await generate(p);
      const only = (await cardsOf(popup)).flat().map(c=>c.no);
      check("[5] 只印乙、丙組", JSON.stringify(only)===JSON.stringify(["05","06","07","08","09"]), only);
      await closePreview(popup);
      await p.selectOption("#ccGrouping","class");
      popup = await generate(p);
      const cls = (await cardsOf(popup)).map(s=>s.map(c=>`${c.no}@${c.meta.split(" · ")[1]}`));
      check("[5] 依課堂小組：一組 01、05、09；二組 02、06；未分組其餘", JSON.stringify(cls)===JSON.stringify([["01@課堂一組","05@課堂一組","09@課堂一組"],["02@課堂二組","06@課堂二組"],["03@未分組","04@未分組","07@未分組","08@未分組"],["10@未分組","11@未分組"]]), cls);
      await closePreview(popup);
      check("[5] 匯出前後資料完全相同", JSON.stringify(await snap())===JSON.stringify(before));
      check("[5] 沒有頁面錯誤", errs.length===0, errs);
      await ctx.close();
    }

    /* [6] 不呼叫 window.open／window.print；重複下載；產生失敗時提示；沒有小組時只有座號排列 */
    {
      const {ctx,p,errs,before,snap} = await open();
      await p.evaluate(()=>{ window.__calls={open:0,print:0}; window.open=()=>{ window.__calls.open++; return null; }; window.print=()=>{ window.__calls.print++; }; });
      await p.click("#correctionCardBtn");
      await generate(p);
      check("[6] 下載 PDF 時不開新視窗、不叫出列印畫面", JSON.stringify(await p.evaluate(()=>window.__calls))===JSON.stringify({open:0,print:0}));
      const first = lastPdf.size; await generate(p);
      check("[6] 再按一次可再下載一份相同頁數的 PDF", pdfOk(lastPdf,3) && Math.abs(lastPdf.size-first)<first*0.05, {first, second:lastPdf.size});
      check("[6] 沒有留下任何畫面元素（列印預覽已移除）", !(await p.$("#ccPrintOverlay")) && !(await p.$("#ccPrintStyle")));
      const alerts=[]; p.on("dialog",d=>{ alerts.push(d.message()); d.accept(); });
      await p.evaluate(()=>{ window.__toDataURL=HTMLCanvasElement.prototype.toDataURL; HTMLCanvasElement.prototype.toDataURL=()=>{ throw new Error("虛構的畫布錯誤"); }; });
      await p.click("#ccExportBtn"); await p.waitForTimeout(300);
      check("[6] PDF 產生失敗時顯示錯誤，不下載", alerts.length===1 && alerts[0].includes("PDF 產生失敗"), alerts);
      await p.evaluate(()=>{ HTMLCanvasElement.prototype.toDataURL=window.__toDataURL; });
      check("[6] 匯出前後資料完全相同", JSON.stringify(await snap())===JSON.stringify(before));
      await p.evaluate(()=>{ data.assignmentGroups=[]; data.groups=[]; });
      await p.click("#modalClose"); await p.click("#correctionCardBtn");
      const opts = await p.$$eval("#ccGrouping option",o=>o.map(x=>x.value));
      check("[6] 沒有小組時只提供座號排列", JSON.stringify(opts)===JSON.stringify(["none"]), opts);
      check("[6] 沒有頁面錯誤", errs.length===0, errs);
      await ctx.close();
    }
  } finally {
    await browser.close(); server.close();
  }
  const pass = results.filter(Boolean).length;
  console.log(`\n${pass}/${results.length} passed${process.env.KEEP_CARDS?`；輸出：${OUT}`:""}`);
  process.exit(pass===results.length?0:1);
}
run().catch(e=>{ console.error(e); process.exit(1); });
