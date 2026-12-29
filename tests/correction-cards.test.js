#!/usr/bin/env node
/*
 * Classroom Manager — 作業訂正圖卡匯出測試（v2.104，僅供開發，網站不載入）。
 *
 * 執行（於網站根目錄）：node tests/correction-cards.test.js
 *   - SITE_DIR=<網站資料夾>：受測網站，預設為本檔上一層。
 *   - KEEP_CARDS=<資料夾>：保留產生的列印頁 HTML、PDF 與截圖。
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
    // 產生列印頁並回傳新視窗
    async function generate(p){
      const [popup] = await Promise.all([p.context().waitForEvent("page"), p.click("#ccExportBtn")]);
      await popup.waitForLoadState();
      return popup;
    }
    const cardsOf = popup=>popup.$$eval(".sheet",sheets=>sheets.map(sh=>[...sh.querySelectorAll(".card:not(.empty)")].map(c=>({
      no:c.querySelector(".no").textContent, name:c.querySelector(".name").textContent, meta:c.querySelector(".meta").textContent,
      items:[...c.querySelectorAll(".items li .title")].map(t=>t.textContent), notes:[...c.querySelectorAll(".note")].map(t=>t.textContent),
      st:[...c.querySelectorAll(".st")].map(t=>t.textContent), sign:!!c.querySelector(".sign"),
      overflow:(()=>{ const ol=c.querySelector(".items"); return c.scrollHeight>c.clientHeight+1 || ol.scrollHeight>ol.clientHeight+1; })()
    }))));

    /* [1] 開啟與預設選擇 */
    {
      const {ctx,p,errs,before,snap} = await open();
      check("[1] 作業頁有「列印訂正圖卡」按鈕", await p.isVisible("#correctionCardBtn"));
      await p.click("#correctionCardBtn");
      check("[1] 開啟匯出視窗", (await p.textContent("#modalTitle"))==="匯出作業訂正圖卡");
      const all = await p.$$eval("[data-cc-assignment]",els=>els.map(e=>e.dataset.ccAssignment));
      check("[1] 只列出有待訂正學生的作業（12 項，新到舊）", JSON.stringify(all)===JSON.stringify(["a12","a11","a10","a9","a8","a7","a6","a5","a4","a3","a2","a1"]), all);
      check("[1] 預設最多 5 項，預選最新 5 項", JSON.stringify(await checkedIds(p))===JSON.stringify(["a12","a11","a10","a9","a8"]), await checkedIds(p));
      const disabled = await p.$$eval("[data-cc-assignment]:disabled",els=>els.length);
      check("[1] 已達上限時，其餘作業不能再勾選（7 項停用）", disabled===7, disabled);
      const counts = await p.$$eval(".cc-count",els=>els.map(e=>e.textContent));
      check("[1] 人數不含已刪除學生（a12：s1、s2 共 2 人）", counts[0]==="2 人", counts);
      // [2] 調整上限
      await p.fill("#ccMax","3"); await p.dispatchEvent("#ccMax","change");
      check("[2] 上限改為 3：選擇縮減為最新 3 項", JSON.stringify(await checkedIds(p))===JSON.stringify(["a12","a11","a10"]), await checkedIds(p));
      await p.fill("#ccMax","99"); await p.dispatchEvent("#ccMax","change");
      check("[2] 上限超過 12 時限制為 12", (await p.inputValue("#ccMax"))==="12");
      await p.fill("#ccMax","0"); await p.dispatchEvent("#ccMax","change");
      check("[2] 上限小於 1 時限制為 1，選擇只留 1 項", (await p.inputValue("#ccMax"))==="1" && (await checkedIds(p)).length===1);
      // [3] 自行勾選
      await p.fill("#ccMax","5"); await p.dispatchEvent("#ccMax","change");
      await p.click('[data-cc-quick="clear"]');
      check("[3] 全部取消", (await checkedIds(p)).length===0 && await p.isDisabled("#ccExportBtn"));
      for(const id of ["a3","a1","a12"]) await p.check(`[data-cc-assignment="${id}"]`);
      check("[3] 自行勾選 a3、a1、a12", JSON.stringify((await checkedIds(p)).sort())===JSON.stringify(["a1","a12","a3"]));
      const info = await p.textContent("#ccPreviewInfo");
      check("[3] 預覽：s1、s2、s3? 不含；共 2 張、1 頁", info.includes("2 張") && info.includes("1 頁"), info);
      const popup = await generate(p);
      const sheets = await cardsOf(popup);
      const c = sheets.flat();
      check("[3] 只產生有勾選項目的學生：01、02", JSON.stringify(c.map(x=>x.no))===JSON.stringify(["01","02"]), c.map(x=>x.no));
      check("[3] 圖卡只列勾選的作業，依日期由舊到新", JSON.stringify(c[0].items)===JSON.stringify(["虛構作業1",'虛構作業3 <訂正>&"引號"',"虛構作業12"]) && JSON.stringify(c[1].items)===JSON.stringify(["虛構作業1","虛構作業12"]), c.map(x=>x.items));
      check("[3] 顯示備註；預設不顯示狀態標籤與簽名欄", JSON.stringify(c[0].notes)===JSON.stringify(["虛構備註：第 3 題"]) && c.every(x=>!x.st.length&&!x.sign));
      check("[3] 卡片顯示班名", c[0].meta.includes("虛構訂正測試班"));
      fs.writeFileSync(path.join(OUT,"03-自行勾選.html"), await popup.content());
      await popup.close();
      check("[3] 匯出前後 localStorage 與記憶體資料完全相同", JSON.stringify(await snap())===JSON.stringify(before));
      check("[3] 沒有頁面錯誤", errs.length===0, errs);
      await ctx.close();
    }

    /* [4] 最多 12 項、缺交、簽名欄、特殊字元；版面不溢出；PDF 頁數 */
    {
      const {ctx,p,errs,before,snap} = await open();
      await p.click("#correctionCardBtn");
      await p.check("#ccIncludeMissing"); await p.check("#ccSignature");
      await p.fill("#ccMax","12"); await p.dispatchEvent("#ccMax","change");
      await p.click('[data-cc-quick="newest"]');
      check("[4] 上限 12：最新 12 項全部勾選", (await checkedIds(p)).length===12);
      const popup = await generate(p);
      const c = (await cardsOf(popup)).flat();
      check("[4] 勾選缺交後：s3（只有缺交）也產生圖卡；s12（全部完成）不產生", c.some(x=>x.no==="03") && !c.some(x=>x.no==="12"), c.map(x=>x.no));
      const s1 = c.find(x=>x.no==="01"), s2 = c.find(x=>x.no==="02");
      check("[4] 01 號 12 項全部列出", s1.items.length===12, s1.items.length);
      check("[4] 缺交顯示狀態標籤（02 號：待訂正、缺交、待訂正）", JSON.stringify(s2.st)===JSON.stringify(["待訂正","缺交","待訂正"]), s2.st);
      check("[4] 簽名欄出現在每張卡", c.every(x=>x.sign));
      check("[4] 姓名中的 <>& 以文字顯示，未成為 HTML", c.some(x=>x.name==="虛構<學生>&5"));
      check("[4] 所有卡片內容沒有超出卡片範圍（含 12 項＋簽名欄）", c.every(x=>!x.overflow), c.filter(x=>x.overflow).map(x=>x.no));
      const sheets = await popup.$$eval(".sheet",s=>s.map(x=>x.querySelectorAll(".card:not(.empty)").length));
      check("[4] 每頁最多 4 張（11 張 → 4、4、3）", JSON.stringify(sheets)===JSON.stringify([4,4,3]), sheets);
      const box = await popup.$eval(".sheet .card",el=>{ const r=el.getBoundingClientRect(); return {w:r.width,h:r.height}; });
      check("[4] 卡片約為 A4 的四分之一（97 × 140.5 mm）", Math.abs(box.w-97*96/25.4)<3 && Math.abs(box.h-140.5*96/25.4)<3, box);
      const pdf = await popup.pdf({preferCSSPageSize:true, printBackground:true});
      fs.writeFileSync(path.join(OUT,"04-最多12項-缺交-簽名.pdf"), pdf);
      const pages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g)||[]).length;
      check("[4] 列印為 PDF 剛好 3 頁 A4", pages===3, pages);
      const mediaBox = /\/MediaBox\s*\[\s*0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf.toString("latin1"));
      check("[4] PDF 頁面為 A4 直向（595 × 842 pt）", mediaBox && Math.abs(+mediaBox[1]-595.3)<2 && Math.abs(+mediaBox[2]-841.9)<2, mediaBox&&mediaBox.slice(1));
      await popup.setViewportSize({width:900,height:1200});
      await popup.screenshot({path:path.join(OUT,"04-預覽.png"), fullPage:false});
      fs.writeFileSync(path.join(OUT,"04-最多12項-缺交-簽名.html"), await popup.content());
      await popup.close();
      check("[4] 匯出前後資料完全相同", JSON.stringify(await snap())===JSON.stringify(before));
      check("[4] 沒有頁面錯誤", errs.length===0, errs);
      await ctx.close();
    }

    /* [5] 依作業小組、每組新頁、只印部分小組 */
    {
      const {ctx,p,errs,before,snap} = await open();
      await p.click("#correctionCardBtn");
      const opts = await p.$$eval("#ccGrouping option",o=>o.map(x=>x.value));
      check("[5] 排列方式提供：座號、作業小組、課堂小組", JSON.stringify(opts)===JSON.stringify(["none","assignment","class"]), opts);
      await p.selectOption("#ccGrouping","assignment");
      await p.fill("#ccMax","12"); await p.dispatchEvent("#ccMax","change"); await p.click('[data-cc-quick="newest"]');
      const groups = await p.$$eval("[data-cc-group]",e=>e.map(x=>x.dataset.ccGroup));
      check("[5] 小組清單：甲、乙、丙、未分組", JSON.stringify(groups)===JSON.stringify(["ag1","ag2","ag3","__ungrouped"]), groups);
      let popup = await generate(p);
      let sheets = await cardsOf(popup);
      const layout = sheets.map(s=>s.map(c=>`${c.no}@${c.meta.split(" · ")[1]}`));
      // 甲：01、02、04；乙：05、06、07；丙：08、09；未分組：10、11（03 只有缺交、12 全部完成）
      check("[5] 每組從新的一頁開始，組內依座號", JSON.stringify(layout)===JSON.stringify([["01@虛構甲組","02@虛構甲組","04@虛構甲組"],["05@虛構乙組","06@虛構乙組","07@虛構乙組"],["08@虛構丙組","09@虛構丙組"],["10@未分組","11@未分組"]]), layout);
      await popup.close();
      await p.uncheck("#ccNewPage");
      popup = await generate(p);
      sheets = await popup.$$eval(".sheet",s=>s.map(x=>x.querySelectorAll(".card:not(.empty)").length));
      check("[5] 取消「每組新頁」：連續排列（10 張 → 4、4、2）", JSON.stringify(sheets)===JSON.stringify([4,4,2]), sheets);
      await popup.close();
      await p.uncheck('[data-cc-group="ag1"]'); await p.uncheck('[data-cc-group="__ungrouped"]');
      popup = await generate(p);
      const only = (await cardsOf(popup)).flat().map(c=>c.no);
      check("[5] 只印乙、丙組", JSON.stringify(only)===JSON.stringify(["05","06","07","08","09"]), only);
      await popup.close();
      await p.check("#ccNewPage");
      await p.selectOption("#ccGrouping","class");
      popup = await generate(p);
      const cls = (await cardsOf(popup)).map(s=>s.map(c=>`${c.no}@${c.meta.split(" · ")[1]}`));
      check("[5] 依課堂小組：課堂一組 01、05、09；課堂二組 02、06；未分組其餘", JSON.stringify(cls)===JSON.stringify([["01@課堂一組","05@課堂一組","09@課堂一組"],["02@課堂二組","06@課堂二組"],["04@未分組","07@未分組","08@未分組","10@未分組"],["11@未分組"]]), cls);
      await popup.close();
      check("[5] 匯出前後資料完全相同（未呼叫會補建資料的函式）", JSON.stringify(await snap())===JSON.stringify(before));
      check("[5] 沒有頁面錯誤", errs.length===0, errs);
      await ctx.close();
    }

    /* [6] 新視窗被阻擋時改為下載；沒有小組時只有座號排列 */
    {
      const {ctx,p,errs,before,snap} = await open();
      await p.evaluate(()=>{ window.open = ()=>null; const click=HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click=function(){ window.__lastDownloadName=this.download; return click.call(this); }; });
      await p.click("#correctionCardBtn");
      const [dl] = await Promise.all([p.waitForEvent("download"), p.click("#ccExportBtn")]);
      const file = path.join(OUT,"06-下載備援.html"); await dl.saveAs(file);
      const html = fs.readFileSync(file,"utf8");
      // 註：此環境的無頭 Chromium 對非 ASCII 檔名一律回報 "download"，因此直接檢查 <a download> 屬性
      const name = await p.evaluate(()=>window.__lastDownloadName);
      check("[6] 新視窗被阻擋：改為下載 .html 列印檔，檔名含班名與日期", /^作業訂正圖卡-虛構訂正測試班-\d{4}-\d{2}-\d{2}\.html$/.test(name), name);
      check("[6] 下載的列印檔內容完整", html.startsWith("<!DOCTYPE html>") && (html.match(/class="card( |")/g)||[]).length>0);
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
