const APP_VERSION = "2.107";

const STORAGE_KEY = "homeworkTrackerDataV2";
const LEGACY_STORAGE_KEY = "homeworkTrackerDataV1";

// v2.95: A stale open tab must never silently overwrite a newer saved class state.
// Keep a byte-for-byte baseline of the last storage value read or written in this tab.
let __knownStoreRaw = null;
let __storageLoadUnsafe = false;
let __storageWriteBlocked = false;
let __storageWarningShown = false;
// v2.101: Why the most recent persistStoreSafely() call refused or failed to write
// ("unsafe" | "conflict" | "write"); "" after a successful write.
let __lastPersistFailure = "";
// v2.101: Cross-tab write coordination.
// localStorage reads in one tab may lag another tab's write, so "compare then write" alone can let a
// stale tab overwrite newer data. Every write therefore carries a revision number inside the stored
// value (syncRevision), and the latest revision is kept in IndexedDB, whose readwrite transactions run
// one at a time across tabs and always read committed data. A write is allowed only inside such a
// transaction, and only if no newer revision than the one this tab holds has been recorded.
const SYNC_DB_NAME = "homeworkTrackerSync";
const SYNC_STORE_NAME = "meta";
// Failure detection only: some Safari builds never answer indexedDB.open(). Without a limit every
// save would stay queued forever; after it, writes fall back explicitly to the pre-v2.101 check.
const SYNC_DB_OPEN_LIMIT_MS = 2000;
let __heldRevision = 0;          // revision of the data this tab loaded or last wrote
let __knownStoreContent = null;  // __knownStoreRaw without syncRevision; unchanged saves are skipped
                                 // so that merely opening a class does not bump the revision
let __heldRevisionLegacy = true; // loaded data had no syncRevision (written by v2.100 or earlier)
let __syncDbPromise = null;
let __syncUnavailable = false;   // IndexedDB cannot be used: only the pre-v2.101 protection applies
let __pendingCommit = null;      // queued, not yet started commit (shared by callers)
let __pendingCommitForce = false;// an explicit import is among the callers sharing that commit
let __commitTail = Promise.resolve();
// Each tab holds a Web Lock named after its id for its whole lifetime, so another tab can tell
// whether the writer of an unfinished reservation (see commitStoreOnce) is still open.
const TAB_LOCK_PREFIX = "homeworkTrackerTab:";
// An unfinished reservation by another tab ("writing", never marked "done") cannot be told apart
// from here: the writer may have closed before writing localStorage, or after writing it but before
// marking it done; and this tab's own localStorage view may be stale. It is therefore always treated
// as a real, newer revision: this tab stops writing and asks the teacher to download a backup and
// reload. Only after this tab has shown that notice, been reloaded, and still holds the revision the
// reservation was based on (and the writer tab is gone) is a manual "continue from this page" offered;
// it writes a new revision and never reuses the reserved one.
const UNFINISHED_NOTICE_KEY = "homeworkTrackerUnfinishedWrite";
let __unfinishedNoticeAtLoad = null;
try{ __unfinishedNoticeAtLoad = JSON.parse(sessionStorage.getItem(UNFINISHED_NOTICE_KEY)||"null"); }catch(e){}
let __unfinishedRecovery = null;   // reservation the teacher may explicitly continue past
let __unfinishedUnverifiable = false; // the writer tab's end cannot be confirmed (no Web Locks query,
                                      // or its reservation carries no proof that it held its tab lock)
// Data written by v2.100 has no syncRevision. A revision recorded in IndexedDB may only be adopted for
// it when the record is completed ("done", not another tab's "writing" reservation) and its
// contentDigest matches the content this tab actually loaded; otherwise another
// tab may have written newer data between this tab's localStorage read and its IndexedDB read. Then
// this tab stops writing and asks for a reload. If, after that reload, this tab loads the very same
// unrevisioned content while the record is unchanged, that content is the latest saved data (for
// example, a v2.100 tab wrote after a v2.101 one) and the revision is adopted.
const LEGACY_NOTICE_KEY = "homeworkTrackerLegacyUnconfirmed";
let __legacyNoticeAtLoad = null;
try{ __legacyNoticeAtLoad = JSON.parse(sessionStorage.getItem(LEGACY_NOTICE_KEY)||"null"); }catch(e){}
let __supersedeReservation = null; // set only by that explicit action, for one commit
const TAB_ID = uid("tab");
const __tabLockReady = (typeof navigator!=="undefined" && navigator.locks && typeof navigator.locks.request==="function")
  ? new Promise(resolve=>{
      navigator.locks.request(TAB_LOCK_PREFIX+TAB_ID, ()=>{ resolve(true); return new Promise(()=>{}); })
        .catch(()=>resolve(false));
    })
  : Promise.resolve(false);

const STATUS_ORDER = ["pending","submitted","correction","completed","missing"];
const STATUS_LABEL = {
  pending:"未確認",
  submitted:"已交",
  correction:"待訂正",
  completed:"完成",
  missing:"缺交"
};

let store = loadStore();
let activeClassId = null;
let data = defaultData();
let currentPage = "dashboard";
let showAllAssignmentsMode = false;
let showAllContactItemsMode = false;

function defaultData(){
  return {
    version:1,
    class:{name:""},
    students:[],
    assignments:[],
    records:[],
    attendance:[],
    attendanceChecks:[],
    schoolCalendar:[],
    contactItems:[],
    notices:[],
    memos:[],
    scores:{},
    subjects:[
      {id:"sub-chinese",name:"國語"},{id:"sub-math",name:"數學"},{id:"sub-english",name:"英語"},
      {id:"sub-science",name:"自然"},{id:"sub-social",name:"社會"}
    ],
    gradeItems:[],
    groups:[],
    groupScores:{},
    assignmentGroups:[],
    settings:{overdueDays:2,attendancePassword:"1234",missingReviewTime:"12:00",reminderLimit:3,reminderHideClear:true,reminderShowStatus:true,gradeTermsEnabled:false}
  };
}

function loadStore(){
  try{
    const raw = localStorage.getItem(STORAGE_KEY);
    __knownStoreRaw = raw;
    if(raw){
      const parsed = JSON.parse(raw);
      if(parsed && Array.isArray(parsed.classes)){
        const {syncRevision, ...content}=parsed;
        __knownStoreContent=JSON.stringify(content);
        if(Number.isInteger(syncRevision) && syncRevision>0){
          __heldRevision=syncRevision;
          __heldRevisionLegacy=false;
        }
        return {
          version:2,
          classes:parsed.classes.map(c=>({
            id:c.id || uid("c"),
            name:c.name || "未命名班級",
            createdAt:c.createdAt || new Date().toISOString(),
            data:normalizeData(c.data || {})
          }))
        };
      }
      // An existing but unreadable/unsupported V2 store is NOT an empty class list.
      // Never allow a later save to replace it with an empty store.
      __storageLoadUnsafe = true;
      return {version:2, classes:[]};
    }

    const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if(legacyRaw){
      const legacy = normalizeData(JSON.parse(legacyRaw));
      const migrated = {
        version:2,
        classes:[{
          id:uid("c"),
          name:legacy.class.name || "我的班級",
          createdAt:new Date().toISOString(),
          data:legacy
        }]
      };
      const migratedRaw=JSON.stringify(migrated);
      localStorage.setItem(STORAGE_KEY, migratedRaw);
      __knownStoreRaw=migratedRaw;
      __knownStoreContent=migratedRaw;
      return migrated;
    }
  }catch(e){
    console.error("班級資料載入失敗，為保護資料已禁止覆寫原始儲存內容",e);
    __storageLoadUnsafe = true;
  }
  return {version:2, classes:[]};
}

function normalizeData(input){
  return {
    version:1,
    class:{name: input?.class?.name || ""},
    students:Array.isArray(input?.students) ? input.students.map(s=>({...s,tags:Array.isArray(s.tags)?s.tags:[]})) : [],
    assignments:Array.isArray(input?.assignments) ? input.assignments : [],
    records:Array.isArray(input?.records) ? input.records : [],
    attendance:Array.isArray(input?.attendance) ? input.attendance : [],
    attendanceChecks:Array.isArray(input?.attendanceChecks) ? input.attendanceChecks : [],
    schoolCalendar:Array.isArray(input?.schoolCalendar) ? input.schoolCalendar : [],
    contactItems:(Array.isArray(input?.contactItems)
      ? input.contactItems
      : (Array.isArray(input?.contactBook) ? input.contactBook : [])).map((item,index)=>({
        ...item,
        order:Number.isFinite(Number(item?.order)) ? Number(item.order) : index
      })),
    notices:Array.isArray(input?.notices) ? input.notices : [],
    memos:Array.isArray(input?.memos) ? input.memos : [],
    scores:(input?.scores && typeof input.scores==="object") ? input.scores : {},
    subjects:Array.isArray(input?.subjects)&&input.subjects.length ? input.subjects.map(s=>({id:s.id||uid("sub"),name:String(s.name||"").trim()||"未命名科目"})) : [
      {id:"sub-chinese",name:"國語"},{id:"sub-math",name:"數學"},{id:"sub-english",name:"英語"},
      {id:"sub-science",name:"自然"},{id:"sub-social",name:"社會"}
    ],
    gradeItems:Array.isArray(input?.gradeItems) ? input.gradeItems.map(g=>({
      ...g,
      subjectId:g?.subjectId||"",
      // 一筆評量只能歸入單一區段；舊資料預設不分配，絕不自動重算成績。
      gradeTerm:g?.gradeTerm==="midterm"||g?.gradeTerm==="final"?g.gradeTerm:"",
      trackCorrection:Boolean(g?.trackCorrection),
      correctionAssignmentId:g?.correctionAssignmentId||null,
      scores:(g?.scores&&typeof g.scores==="object")?g.scores:{}
    })) : [],
    groups:Array.isArray(input?.groups) ? input.groups : [],
    groupScores:(input?.groupScores && typeof input.groupScores==="object") ? input.groupScores : {},
    assignmentGroups:Array.isArray(input?.assignmentGroups) ? input.assignmentGroups : [],
    seating:{
      rows:Math.max(1,Math.min(10,Number(input?.seating?.rows)||5)),
      cols:Math.max(1,Math.min(10,Number(input?.seating?.cols)||3)),
      slots:Array.isArray(input?.seating?.slots) ? input.seating.slots : [],
      // Preserve legacy blocked-seat flags rather than losing them on load/upgrade.
      blocked:Array.isArray(input?.seating?.blocked) ? input.seating.blocked : [],
      view:input?.seating?.view==="student" ? "student" : "teacher",
      rules:Array.isArray(input?.seating?.rules)?input.seating.rules:[],
      history:Array.isArray(input?.seating?.history)?input.seating.history.slice(0,20):[]
    },
    settings:{
      attendancePassword:typeof input?.settings?.attendancePassword==="string" && input.settings.attendancePassword.length>=4 ? input.settings.attendancePassword : "1234",
      missingReviewTime:isValidMissingReviewTime(input?.settings?.missingReviewTime)?input.settings.missingReviewTime:"12:00",
      overdueDays:Number.isFinite(Number(input?.settings?.overdueDays)) ? Math.max(0, Number(input.settings.overdueDays)) : 2,
      reminderLimit:Math.max(1,Math.min(6,Number(input?.settings?.reminderLimit)||3)),
      reminderHideClear:input?.settings?.reminderHideClear!==false,
      reminderShowStatus:input?.settings?.reminderShowStatus!==false,
      gradeTermsEnabled:input?.settings?.gradeTermsEnabled===true,
      pageLocks:Object.fromEntries(["assignments","contactbook","students","gradebook","scores","seats"].map(page=>{
        const lock=input?.settings?.pageLocks?.[page];
        return [page,{enabled:Boolean(lock?.enabled),password:String(lock?.password||"").slice(0,12)}];
      }))
    }
  };
}

// A warning is deliberately persistent: a toast could disappear before a teacher notices.
function showDataStorageWarning(){
  if(typeof document==="undefined"||!document.body)return;
  let panel=document.getElementById("cmDataSafetyWarning");
  if(!panel){
    panel=document.createElement("aside");
    panel.id="cmDataSafetyWarning";
    panel.className="cm-data-safety-warning";
    panel.setAttribute("role","alert");
    const message=document.createElement("div");
    message.className="cm-data-safety-message";
    const actions=document.createElement("div");
    actions.className="cm-data-safety-actions";
    const backup=document.createElement("button");
    backup.type="button";backup.textContent="下載本頁資料備份";
    backup.addEventListener("click",downloadCurrentTabDataBackup);
    const reload=document.createElement("button");
    reload.type="button";reload.textContent="重新載入最新資料";
    reload.addEventListener("click",()=>location.reload());
    const recover=document.createElement("button");
    recover.type="button";recover.className="cm-data-safety-recover";recover.textContent="確認從本頁資料繼續";
    recover.hidden=true;
    recover.addEventListener("click",continueFromThisPageAfterUnfinishedWrite);
    actions.append(backup,reload,recover);panel.append(message,actions);
    document.body.appendChild(panel);
  }
  const message=panel.querySelector(".cm-data-safety-message");
  if(message)message.textContent=__storageLoadUnsafe
    ? "資料安全保護：原始班級資料無法正確讀取，已暫停儲存，避免清空現有紀錄。請保留原分頁並先備份資料。"
    : __lastPersistFailure==="legacyUnconfirmed"
    ? "資料安全保護：本頁讀入的是尚未加上修訂號的舊版資料，但其他分頁已用新版儲存過，無法確認本頁內容是否為最新。為保留已儲存的資料，本頁已停止寫入。請先下載本頁資料備份，再重新載入；重新載入後即可繼續操作。"
    : __lastPersistFailure==="unfinished"
    ? (__unfinishedUnverifiable
        ? "資料安全保護：另一個分頁有一次儲存尚未確認完成，目前無法確認原寫入分頁是否已結束，因此仍無法安全繼續寫入。請先下載本頁資料備份，關閉本網站的其他分頁後重新載入；重新載入後若讀到最新已儲存的資料即可繼續。若重新載入後仍出現此訊息，請改用較新版本的瀏覽器開啟本網站。"
      : __unfinishedRecovery
        ? "資料安全保護：先前另一個分頁的一次儲存尚未確認完成，該分頁已關閉；重新載入後讀到的仍是那次儲存之前的資料，表示那次儲存很可能沒有寫入。若已確認沒有其他分頁開著本網站，可先下載本頁資料備份，再按「確認從本頁資料繼續」。"
        : "資料安全保護：另一個分頁有一次儲存尚未確認完成（該分頁可能已關閉）。為保留可能已儲存的資料，本頁已停止寫入。請先下載本頁資料備份，再重新載入；重新載入後會讀到最新已儲存的資料，即可繼續操作。")
    : "資料安全保護：偵測到其他分頁修改了班級資料，或儲存失敗。本頁已暫停寫入，避免將較新的資料覆蓋成舊版本。請先下載本頁備份，再重新載入。";
  const recover=panel.querySelector(".cm-data-safety-recover");
  if(recover)recover.hidden=!(__lastPersistFailure==="unfinished"&&__unfinishedRecovery);
  __storageWarningShown=true;
}
function downloadCurrentTabDataBackup(){
  try{
    const cls=activeClassId?store.classes.find(c=>c.id===activeClassId):null;
    const backup=__storageLoadUnsafe
      ? (localStorage.getItem(STORAGE_KEY)||localStorage.getItem(LEGACY_STORAGE_KEY)||JSON.stringify(store))
      : JSON.stringify(cls?{
          app:"classroom-manager",version:APP_VERSION,backupDate:new Date().toISOString(),
          className:cls.name,data:cls.data
        }:{app:"classroom-manager",version:APP_VERSION,backupDate:new Date().toISOString(),classes:store.classes},null,2);
    const file=new Blob([backup],{type:"application/json"});
    const url=URL.createObjectURL(file);
    const a=document.createElement("a");a.href=url;
    // The name says the file holds THIS tab's in-memory data, and which class(es).
    const scope=__storageLoadUnsafe?"原始儲存內容":(cls?(cls.name||"未命名班級"):"全部班級");
    const safeScope=String(scope).replace(/[\\/:*?"<>|]/g,"-");
    a.download=`ClassroomManager-資料安全備份-本頁-${safeScope}-${new Date().toISOString().slice(0,19).replace(/[T:]/g,"-")}.json`;
    document.body.appendChild(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),3000);
  }catch(e){console.error("備份下載失敗",e);alert("備份無法下載，請保留此分頁並勿清除瀏覽器資料。");}
}
function storeRawForRevision(content, revision){
  // syncRevision is an extra top-level field; older versions ignore it (and drop it when they save).
  return `${content.slice(0,-1)},"syncRevision":${revision}}`;
}
function recordPersistFailure(reason, error){
  __storageWriteBlocked=true;
  __lastPersistFailure=reason;
  if(reason==="conflict"||reason==="unfinished"||reason==="legacyUnconfirmed")console.warn("資料寫入已停止：無法確認本頁持有最新的班級資料",reason);
  else console.error("班級資料寫入失敗，已啟動防覆寫保護",error);
  showDataStorageWarning();
  return false;
}
function showSyncUnavailableNotice(){
  if(typeof document==="undefined"||!document.body||document.getElementById("cmSyncUnavailableNotice"))return;
  const panel=document.createElement("aside");
  panel.id="cmSyncUnavailableNotice";
  panel.className="cm-data-safety-warning";
  panel.setAttribute("role","status");
  const message=document.createElement("div");
  message.className="cm-data-safety-message";
  message.textContent="提醒：此瀏覽器無法提供跨分頁寫入協調（IndexedDB 無法使用），只能沿用基本的防覆寫檢查。請只在一個分頁開啟本網站，避免兩個分頁同時儲存時互相覆蓋。";
  const actions=document.createElement("div");
  actions.className="cm-data-safety-actions";
  const close=document.createElement("button");
  close.type="button";close.textContent="知道了";
  close.addEventListener("click",()=>panel.remove());
  actions.append(close);panel.append(message,actions);
  document.body.appendChild(panel);
}
function markSyncUnavailable(error){
  if(!__syncUnavailable)console.warn("IndexedDB 無法使用，跨分頁寫入協調停用",error);
  __syncUnavailable=true;
  showSyncUnavailableNotice();
  return null;
}
async function contentDigest(text){
  if(text==null)return null;
  try{
    if(typeof crypto!=="undefined"&&crypto.subtle&&typeof TextEncoder!=="undefined"){
      const hash=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text));
      return "sha256:"+Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
    }
  }catch(e){}
  // Fallback where SubtleCrypto is unavailable (non-secure context): FNV-1a plus length.
  let h=0x811c9dc5;
  for(let i=0;i<text.length;i++){h^=text.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}
  return `fnv1a:${h.toString(16)}:${text.length}`;
}
async function adoptRevisionForLegacyData(meta){
  // A "writing" reservation belongs to the tab that made it and may not have reached localStorage
  // yet: never adopt it (not after a reload, not on a matching notice or digest). Treat it like any
  // other tab's unfinished reservation: stop writing, explain how to recover. Only a completed ("done")
  // record can be the revision of content already saved. Records from before reservations existed
  // have no state and were written in one step, so they count as completed.
  if(meta.state==="writing"){
    await handleUnfinishedReservation(meta);
    return false;
  }
  const rev=Number(meta.rev)||0;
  const loadedDigest=await contentDigest(__knownStoreContent);
  const notice={rev, at:meta.at||null, digest:loadedDigest};
  const sameAsNotice=__legacyNoticeAtLoad&&__legacyNoticeAtLoad.rev===notice.rev&&
    __legacyNoticeAtLoad.at===notice.at&&__legacyNoticeAtLoad.digest===notice.digest;
  if((meta.contentDigest&&meta.contentDigest===loadedDigest)||sameAsNotice){
    __heldRevision=Math.max(__heldRevision,rev);
    try{sessionStorage.removeItem(LEGACY_NOTICE_KEY);}catch(e){}
    return true;
  }
  // Cannot confirm that this revision belongs to the content on this page: keep saved data safe.
  try{sessionStorage.setItem(LEGACY_NOTICE_KEY,JSON.stringify(notice));}catch(e){}
  recordPersistFailure("legacyUnconfirmed");
  return false;
}
function readSyncMeta(db){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(SYNC_STORE_NAME,"readonly");
    const req=tx.objectStore(SYNC_STORE_NAME).get(STORAGE_KEY);
    req.onsuccess=()=>resolve(req.result||null);
    req.onerror=()=>reject(req.error);
  });
}
function openSyncDb(){
  if(__syncDbPromise)return __syncDbPromise;
  __syncDbPromise=new Promise(resolve=>{
    let req, settled=false;
    const done=db=>{if(settled){if(db)db.close();return;}settled=true;resolve(db);};
    try{
      if(typeof indexedDB==="undefined"||!indexedDB)return done(null);
      req=indexedDB.open(SYNC_DB_NAME,1);
    }catch(e){return done(null);}
    setTimeout(()=>done(null),SYNC_DB_OPEN_LIMIT_MS);
    req.onupgradeneeded=()=>{req.result.createObjectStore(SYNC_STORE_NAME);};
    req.onsuccess=()=>{const db=req.result;db.onversionchange=()=>db.close();done(db);};
    req.onerror=()=>done(null);
    req.onblocked=()=>done(null);
  }).then(async db=>{
    if(!db)return markSyncUnavailable();
    try{
      if(__heldRevisionLegacy){
        const meta=await readSyncMeta(db);
        __heldRevisionLegacy=false;
        if(meta)await adoptRevisionForLegacyData(meta);
        // No record yet: normal upgrade path, revisions start from this tab's first write.
      }
      return db;
    }catch(e){return markSyncUnavailable(e);}
  });
  return __syncDbPromise;
}
// Pre-v2.101 protection, used only when IndexedDB is unavailable.
function commitStoreWithoutCoordination(content){
  try{
    if(localStorage.getItem(STORAGE_KEY)!==__knownStoreRaw)return recordPersistFailure("conflict");
    const nextRevision=__heldRevision+1;
    const nextRaw=storeRawForRevision(content,nextRevision);
    localStorage.setItem(STORAGE_KEY,nextRaw);
    __knownStoreRaw=nextRaw;__knownStoreContent=content;__heldRevision=nextRevision;__lastPersistFailure="";
    return true;
  }catch(e){return recordPersistFailure("write",e);}
}
function syncMetaTransaction(db, work){
  // Runs work(store, result) inside one readwrite transaction; resolves {ok, value} after commit.
  return new Promise(resolve=>{
    let tx, value;
    try{tx=db.transaction(SYNC_STORE_NAME,"readwrite");}catch(e){return resolve({ok:false,error:e});}
    const meta=tx.objectStore(SYNC_STORE_NAME);
    try{
      const req=meta.get(STORAGE_KEY);
      req.onsuccess=()=>{
        try{value=work(meta, req.result||null);}
        catch(e){value={error:e};try{tx.abort();}catch(_){}}
      };
    }catch(e){return resolve({ok:false,error:e});}
    tx.oncomplete=()=>resolve({ok:true,value});
    tx.onabort=tx.onerror=()=>resolve({ok:false,value,error:tx.error});
  });
}
async function isWriterTabClosed(writer){
  // Without Web Locks the writer tab's state is unknown (callers decide how to treat that).
  if(!writer||typeof navigator==="undefined"||!navigator.locks||typeof navigator.locks.query!=="function")return false;
  try{
    const state=await navigator.locks.query();
    return !(state.held||[]).some(l=>l.name===TAB_LOCK_PREFIX+writer);
  }catch(e){return false;}
}
// Two phases, so that localStorage is never ahead of the revision record:
//  1. In one IndexedDB readwrite transaction: check that no newer revision exists, then record a
//     reservation {rev:next, state:"writing", writer:this tab}. Other tabs' transactions run before
//     or after this one, never interleaved, and from then on see the newer revision.
//  2. Only after that transaction has committed: write localStorage; then mark the record "done".
// A failed reservation means nothing was written. A failed localStorage write releases the
// reservation. A failed "done" mark leaves a correct revision behind (data saved, others blocked).
async function commitStoreOnce(force=false){
  if(__storageLoadUnsafe||__storageWriteBlocked){
    __lastPersistFailure=__storageLoadUnsafe?"unsafe":(__lastPersistFailure||"conflict");
    showDataStorageWarning();return false;
  }
  const db=await openSyncDb();
  let content;
  try{content=JSON.stringify(store);}catch(e){return recordPersistFailure("write",e);}
  // Unchanged content needs no write (opening a class must not bump the revision), except for an
  // explicit import: its success must be confirmed against the current revision.
  if(!force&&content===__knownStoreContent)return true;
  if(!db)return commitStoreWithoutCoordination(content);
  // Whether this tab really holds its tab lock. Only then can another tab later conclude, from the lock
  // being gone, that this tab has ended; the reservation records this as writerLock.
  const holdsTabLock=(await __tabLockReady)===true;
  const supersede=__supersedeReservation;__supersedeReservation=null;
  const digest=await contentDigest(content);

  let failure=null, unfinished=null;
  const reservation=await syncMetaTransaction(db,(meta,latest)=>{
    if(__storageLoadUnsafe){failure="unsafe";throw new Error("unsafe");}
    if(__storageWriteBlocked){failure="blocked";throw new Error("blocked");}
    const latestRevision=Number(latest?.rev)||0;
    const explicitlySuperseded=Boolean(supersede&&latest&&latest.state==="writing"&&latest.writerLock===true&&latest.writer===supersede.writer&&
      latest.at===supersede.at&&latest.rev===supersede.rev&&(Number(latest.baseRev)||0)===__heldRevision);
    if(latestRevision>__heldRevision&&!explicitlySuperseded){
      // Never reuse or roll back a revision: an unfinished reservation may already have written data.
      if(latest.state==="writing"&&latest.writer!==TAB_ID){failure="unfinished";unfinished=latest;}
      else failure="conflict";
      throw new Error(failure);
    }
    if(localStorage.getItem(STORAGE_KEY)!==__knownStoreRaw){failure="conflict";throw new Error("conflict");}
    const record={rev:Math.max(latestRevision,__heldRevision)+1,baseRev:latestRevision,state:"writing",writer:TAB_ID,writerLock:holdsTabLock,at:new Date().toISOString(),contentDigest:digest};
    meta.put(record,STORAGE_KEY);
    return {record,previous:latest};
  });
  if(!reservation.ok){
    if(failure==="blocked"){__lastPersistFailure=__lastPersistFailure||"conflict";showDataStorageWarning();return false;}
    if(failure==="unfinished")return handleUnfinishedReservation(unfinished);
    // Nothing has been written to localStorage.
    return recordPersistFailure(failure||"coordination",reservation.error||reservation.value?.error);
  }
  const {record,previous}=reservation.value;
  const nextRaw=storeRawForRevision(content,record.rev);
  try{
    localStorage.setItem(STORAGE_KEY,nextRaw);
  }catch(e){
    // Release our reservation (only if it is still ours) so the stored revision matches the data.
    await syncMetaTransaction(db,(meta,latest)=>{
      if(latest&&latest.writer===TAB_ID&&latest.at===record.at&&latest.rev===record.rev){
        if(previous)meta.put(previous,STORAGE_KEY);else meta.delete(STORAGE_KEY);
      }
    });
    return recordPersistFailure("write",e);
  }
  __knownStoreRaw=nextRaw;__knownStoreContent=content;__heldRevision=record.rev;__lastPersistFailure="";
  __unfinishedRecovery=null;
  try{sessionStorage.removeItem(UNFINISHED_NOTICE_KEY);}catch(e){}
  const done=await syncMetaTransaction(db,(meta,latest)=>{
    if(latest&&latest.writer===TAB_ID&&latest.at===record.at&&latest.rev===record.rev)meta.put({...record,state:"done"},STORAGE_KEY);
  });
  // The data is saved and the reservation already carries its revision, so other tabs stay blocked.
  if(!done.ok)console.warn("協調記錄未能標記完成；資料已儲存，修訂號仍有效",done.error);
  return true;
}
function sameReservation(a,b){
  return Boolean(a&&b&&a.writer===b.writer&&a.at===b.at&&a.rev===b.rev);
}
async function handleUnfinishedReservation(reservation){
  // Offer the manual continue only on a reload after this tab already showed the notice for this
  // very reservation, while still holding its base revision, and with the writer tab gone.
  // Replacing another tab's reservation is allowed only when that tab is confirmed to have ended:
  // the reservation must prove the writer held its tab lock (writerLock === true; reservations made
  // before this field existed have no proof), and this tab must be able to see that the lock is gone.
  let offer=false;
  const locksQueryAvailable=typeof navigator!=="undefined"&&navigator.locks&&typeof navigator.locks.query==="function";
  __unfinishedUnverifiable=!locksQueryAvailable||reservation.writerLock!==true;
  if(!__unfinishedUnverifiable&&sameReservation(__unfinishedNoticeAtLoad,reservation)&&(Number(reservation.baseRev)||0)===__heldRevision){
    offer=await isWriterTabClosed(reservation.writer);
  }
  __unfinishedRecovery=offer?{writer:reservation.writer,at:reservation.at,rev:reservation.rev}:null;
  try{sessionStorage.setItem(UNFINISHED_NOTICE_KEY,JSON.stringify({writer:reservation.writer,at:reservation.at,rev:reservation.rev}));}catch(e){}
  return recordPersistFailure("unfinished");
}
async function continueFromThisPageAfterUnfinishedWrite(){
  const target=__unfinishedRecovery;
  if(!target||__unfinishedUnverifiable)return;
  const ok=confirm("確認從本頁資料繼續？\n\n將以本頁目前顯示的資料作為最新版本儲存。若先前那次未確認完成的儲存其實已寫入，那筆資料會被本頁資料取代。\n\n按「確定」後會先下載本頁資料備份，再繼續儲存；按「取消」則維持停止寫入。");
  if(!ok)return;
  downloadCurrentTabDataBackup();
  __supersedeReservation=target;
  __storageWriteBlocked=false;__lastPersistFailure="";
  const saved=await persistStoreSafely({force:true});
  if(saved){
    document.getElementById("cmDataSafetyWarning")?.remove();
    __storageWarningShown=false;
    toast("已從本頁資料繼續儲存");
  }
}

// All writes of STORAGE_KEY go through here. Returns a Promise<boolean>; callers that do not need
// the result may ignore it. Calls made while a commit is queued share it (it writes the latest store).
function persistStoreSafely(options={}){
  // A parsing error is not permission to replace the stored record with empty defaults.
  if(__storageLoadUnsafe||__storageWriteBlocked){
    __lastPersistFailure=__storageLoadUnsafe?"unsafe":(__lastPersistFailure||"conflict");
    showDataStorageWarning();return Promise.resolve(false);
  }
  if(options.force)__pendingCommitForce=true;
  if(__pendingCommit)return __pendingCommit;
  const commit=__commitTail.then(()=>{
    let force=false;
    if(__pendingCommit===commit){__pendingCommit=null;force=__pendingCommitForce;__pendingCommitForce=false;}
    return commitStoreOnce(force);
  });
  __pendingCommit=commit;
  __commitTail=commit.then(()=>{},()=>{});
  return commit;
}
function isCrossTabCoordinationAvailable(){
  return openSyncDb().then(db=>Boolean(db));
}

function saveData(){
  if(activeClassId){
    const cls = store.classes.find(c=>c.id===activeClassId);
    if(cls){
      cls.name = data.class.name || cls.name || "未命名班級";
      cls.data = data;
    }
  }
  const saved=persistStoreSafely();
  if(activeClassId) renderPage(currentPage);
  else renderClassHome();
  return saved;
}

// v2.101: Single-class backup import must only report success after the browser write succeeds.
// saveData()/persistStoreSafely() now resolve asynchronously (see commitStoreOnce).
// The candidate is swapped in, persisted through the existing stale-tab guard, and rolled back
// in memory if the write is refused, so the screen, class name and rescue download keep
// showing this tab's own data rather than the unsaved candidate.
async function commitClassImport(cls, candidate, nextName){
  const previous={data:cls.data,name:cls.name,active:cls.id===activeClassId?data:null};
  // Home card name (cls.name) and in-class name (data.class.name) must agree after import.
  candidate.class.name=nextName;
  cls.data=candidate;
  cls.name=nextName;
  if(cls.id===activeClassId)data=candidate;
  if(await persistStoreSafely({force:true}))return true;
  // Roll back the import target only. The teacher may have switched class while the write was
  // pending: the class now on screen (and its `data`) must be left alone unless it is the target.
  cls.data=previous.data;
  cls.name=previous.name;
  if(cls.id===activeClassId){
    data=previous.active||normalizeData(previous.data);
    data.class.name=cls.name||data.class.name;
    cls.data=data;
  }
  return false;
}
function classImportFailureMessage(){
  if(__lastPersistFailure==="write")
    return "匯入未完成：瀏覽器儲存空間不足或無法寫入，這次匯入沒有儲存。\n\n瀏覽器中仍保留原本已儲存的班級資料，畫面也維持原本內容；匯入檔未被修改。請先下載本頁備份，清出空間後重新載入再匯入。";
  if(__lastPersistFailure==="legacyUnconfirmed")
    return "匯入未完成：本頁讀入的是尚未加上修訂號的舊版資料，但其他分頁已用新版儲存過，無法確認本頁內容是否為最新。為保留已儲存的資料，這次匯入沒有寫入。\n\n請先下載本頁資料備份，再重新載入本頁；重新載入後即可重新匯入。";
  if(__lastPersistFailure==="unfinished")
    return "匯入未完成：另一個分頁有一次儲存尚未確認完成（該分頁可能已關閉）。為保留可能已儲存的資料，這次匯入沒有寫入。\n\n請先下載本頁資料備份，再重新載入本頁；重新載入後會讀到最新已儲存的資料，再重新匯入。";
  if(__lastPersistFailure==="coordination")
    return "匯入未完成：無法寫入跨分頁協調記錄（IndexedDB），為避免與其他分頁互相覆蓋，這次匯入沒有寫入。\n\n瀏覽器中仍保留原本已儲存的班級資料，畫面也維持原本內容；匯入檔未被修改。請先下載本頁備份，再重新載入。";
  if(__lastPersistFailure==="unsafe")
    return "匯入未完成：原始班級資料無法正確讀取，為避免覆蓋已暫停寫入，這次匯入沒有儲存。\n\n請保留此分頁並先下載備份。";
  return "匯入未完成：偵測到其他分頁已修改班級資料。為避免把較新的資料覆蓋成舊版本，這次匯入沒有寫入。\n\n瀏覽器中保留的是其他分頁最後儲存的版本。「下載本頁資料備份」下載的是本次匯入前，本頁保留的資料（檔名含「本頁」），不含這次匯入的檔案；匯入檔仍保留在原位置。請重新載入後再匯入。";
}
// A multi-class rescue file has classes[] at the root; single-class entries must stop before any change.
function isMultiClassRescueFile(obj){
  return Boolean(obj && typeof obj==="object" && Array.isArray(obj.classes));
}
const CLASS_SWITCHED_DURING_IMPORT_MESSAGE="讀取備份檔期間已切換或離開班級。為避免把備份匯入錯誤的班級，已取消匯入，所有班級資料均未變更。請回到要還原的班級重新選擇檔案。";
const INVALID_CLASS_BACKUP_MESSAGE="這不是有效的單班級備份檔；為保護原有資料，已取消匯入。";
function classImportConfirmMessage(targetName, backupName, detail){
  return `確定要匯入備份嗎？\n\n即將被取代的目標班級：${targetName||"未命名班級"}\n備份檔中的班級：${backupName||"未命名"}${detail?`\n${detail}`:""}\n\n目標班級的資料會被備份內容取代。`;
}
// Reading, saving and redrawing fail for different reasons; a redraw error after a successful
// write must not be reported as "cannot import".
function finishClassImport(saved, render, successMessage){
  let rendered=true;
  try{render();}catch(e){rendered=false;console.error("匯入後畫面更新失敗",e);}
  if(!saved){alert(classImportFailureMessage());return;}
  if(!rendered){alert("備份已匯入，但更新畫面時發生錯誤。\n\n資料已儲存，請重新載入以更新畫面。");return;}
  toast(successMessage);
}
const NO_COORDINATION_IMPORT_MESSAGE="此瀏覽器無法提供跨分頁寫入協調（IndexedDB 無法使用），無法保證其他分頁不會同時寫入。\n\n請先關閉本網站的其他分頁，再按「確定」繼續匯入；按「取消」則不匯入，資料不會變更。";
const MULTI_CLASS_RESCUE_MESSAGE="這是多班救援檔（內含多個班級），目前入口僅支援單班還原；為保護原有資料，已取消匯入，所有班級資料均未變更。";

function uid(prefix="id"){
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2,8)}`;
}

function localDateString(d=new Date()){
  const pad = n => String(n).padStart(2,"0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
}

function formatDate(dateStr){
  if(!dateStr) return "";
  const [y,m,d] = dateStr.split("-");
  return `${y}/${m}/${d}`;
}

function formatToday(){
  const d = new Date();
  const names = ["日","一","二","三","四","五","六"];
  return `${d.getFullYear()} / ${String(d.getMonth()+1).padStart(2,"0")} / ${String(d.getDate()).padStart(2,"0")}　星期${names[d.getDay()]}`;
}


function daysSinceDate(dateStr){
  if(!dateStr) return 0;
  const parts = dateStr.split("-").map(Number);
  if(parts.length!==3 || parts.some(n=>!Number.isFinite(n))) return 0;
  const target = new Date(parts[0], parts[1]-1, parts[2]);
  const today = new Date();
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const startTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate());
  return Math.floor((startToday - startTarget) / 86400000);
}

function overdueThresholdDays(){
  const value = Number(data?.settings?.overdueDays);
  return Number.isFinite(value) ? Math.max(0, value) : 2;
}

function getRecord(assignmentId, studentId){
  return data.records.find(r => r.assignmentId === assignmentId && r.studentId === studentId);
}

function ensureRecord(assignmentId, studentId){
  let r = getRecord(assignmentId, studentId);
  if(!r){
    r = {assignmentId, studentId, status:"pending", note:""};
    data.records.push(r);
  }
  return r;
}

// HH:mm, 24-hour local time; fallback preserves previous 12:00 behavior.
function isValidMissingReviewTime(value){
  return typeof value==="string"&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}
function missingReviewTime(classData){
  const value=classData?.settings?.missingReviewTime;
  return isValidMissingReviewTime(value)?value:"12:00";
}
function isAfterMissingReviewTime(classData,now){
  const [hour,minute]=missingReviewTime(classData).split(":").map(Number);
  return now.getHours()*60+now.getMinutes()>=hour*60+minute;
}
// v2.79：下一個實際上課日為批改日，當天達到班級設定的 HH:mm 才轉缺交。
// 例如 10/12 作業 → 10/13 批改 → 10/13 12:00 起，未確認者轉缺交。
// 依班級行事曆排除假日；請假造成的缺交仍依原規則即時處理。
function nextClassSchoolDay(classData,dateStr){
  const parts=String(dateStr||"").split("-").map(Number);
  if(parts.length!==3||parts.some(n=>!Number.isFinite(n)))return "";
  const d=new Date(parts[0],parts[1]-1,parts[2],12);
  if(d.getFullYear()!==parts[0]||d.getMonth()!==parts[1]-1||d.getDate()!==parts[2])return "";
  for(let i=0;i<370;i++){
    d.setDate(d.getDate()+1);
    const date=localDateString(d);
    const special=(classData.schoolCalendar||[]).filter(e=>e.date===date&&e.type!=="event").at(-1);
    if(special ? special.type==="school" : d.getDay()!==0&&d.getDay()!==6)return date;
  }
  return "";
}
// v2.79：僅管理系統附加的請假備註，不覆蓋教師自行輸入的內容。
const AUTO_LEAVE_NOTE="【請假】";
function syncAutoLeaveNote(record,shouldMark){
  record.note=String(record.note||"");
  if(shouldMark){
    if(!record.autoLeaveNote){
      if(!record.note.includes(AUTO_LEAVE_NOTE)){
        record.note=record.note ? `${record.note} ${AUTO_LEAVE_NOTE}` : AUTO_LEAVE_NOTE;
        record.autoLeaveNote=true;
      }
    }
  }else if(record.autoLeaveNote){
    record.note=record.note.replace(/(?:\s*)【請假】/g,"").trim();
    delete record.autoLeaveNote;
  }
}
// v2.79: reconcile both automatic causes together; manual states always win.
function markPastPendingAssignmentsMissing(classData,now=new Date()){
  // Accept a YYYY-MM-DD test date as noon of that date for backward-compatible callers.
  if(typeof now==="string")now=new Date(`${now}T12:00:00`);
  if(!(now instanceof Date)||Number.isNaN(now.getTime()))now=new Date();
  const today=localDateString(now);
  const reachedReviewTime=isAfterMissingReviewTime(classData,now);
  if(!classData||!Array.isArray(classData.assignments)||!Array.isArray(classData.students))return 0;
  classData.records ||= [];
  const studentIds=new Set(classData.students.map(s=>s.id));
  const assignmentById=new Map(classData.assignments.map(a=>[a.id,a]));
  const gradingById=new Map(classData.assignments.map(a=>[a.id,nextClassSchoolDay(classData,a.date)]));
  // Leave is linked to the previous actual school day under this class calendar.
  const leaveByStudentAndDate=new Map();
  for(const entry of classData.attendance||[]){
    if(entry.status!=="leave"||!studentIds.has(entry.studentId))continue;
    const parts=String(entry.date||"").split("-").map(Number);
    if(parts.length!==3||parts.some(n=>!Number.isFinite(n)))continue;
    const d=new Date(parts[0],parts[1]-1,parts[2],12);
    if(d.getFullYear()!==parts[0]||d.getMonth()!==parts[1]-1||d.getDate()!==parts[2])continue;
    let prev="";
    for(let i=0;i<370;i++){
      d.setDate(d.getDate()-1);
      const candidate=localDateString(d);
      const special=(classData.schoolCalendar||[]).filter(e=>e.date===candidate&&e.type!=="event").at(-1);
      if(special ? special.type==="school" : d.getDay()!==0&&d.getDay()!==6){prev=candidate;break;}
    }
    if(prev)leaveByStudentAndDate.set(entry.studentId+"|"+prev,entry.date);
  }
  let changed=0;
  for(const assignment of classData.assignments){
    const gradingDate=gradingById.get(assignment.id);
    if(!gradingDate)continue;
    const overdue=gradingDate<today||(gradingDate===today&&reachedReviewTime);
    for(const student of classData.students){
      const leaveDate=leaveByStudentAndDate.get(student.id+"|"+assignment.date);
      let record=classData.records.find(r=>r.assignmentId===assignment.id&&r.studentId===student.id);
      if(!record){
        if(!overdue&&!leaveDate)continue;
        record={assignmentId:assignment.id,studentId:student.id,status:"missing",note:""};
        if(overdue)record.autoOverdue=true;
        if(leaveDate)record.autoLeaveDate=leaveDate;
        syncAutoLeaveNote(record,!!leaveDate);
        classData.records.push(record);
        changed++;
        continue;
      }
      const owned=!!(record.autoOverdue||record.autoLeaveDate);
      if(!owned&&record.status!=="pending"){
        syncAutoLeaveNote(record,false);
        continue; // teacher-owned status
      }
      if(owned&&record.status!=="missing"&&record.status!=="pending"){
        delete record.autoOverdue;
        delete record.autoLeaveDate;
        syncAutoLeaveNote(record,false);
        changed++;
        continue;
      }
      const before=JSON.stringify([record.status,record.autoOverdue||false,record.autoLeaveDate||"",record.note||""]);
      if(overdue||leaveDate){
        record.status="missing";
        if(overdue)record.autoOverdue=true;else delete record.autoOverdue;
        if(leaveDate)record.autoLeaveDate=leaveDate;else delete record.autoLeaveDate;
      }else if(owned){
        record.status="pending";
        delete record.autoOverdue;
        delete record.autoLeaveDate;
      }
      syncAutoLeaveNote(record,!!leaveDate && record.status==="missing");
      if(before!==JSON.stringify([record.status,record.autoOverdue||false,record.autoLeaveDate||"",record.note||""]))changed++;
    }
  }
  return changed;
}
function updateAllClassesForDate(now=new Date()){
  let changed=0;
  for(const cls of store.classes){
    const classData=(cls.id===activeClassId)?data:cls.data;
    changed+=markPastPendingAssignmentsMissing(classData,now);
  }
  if(changed){
    if(activeClassId){
      const cls=store.classes.find(c=>c.id===activeClassId);
      if(cls)cls.data=data;
    }
    persistStoreSafely();
  }
  return changed;
}

function assignmentCounts(assignmentId){
  const counts = {pending:0,submitted:0,correction:0,completed:0,missing:0};
  data.students.forEach(s=>{
    const r = getRecord(assignmentId, s.id);
    counts[r?.status || "pending"]++;
  });
  return counts;
}

function assignmentProgress(assignmentId){
  const counts = assignmentCounts(assignmentId);
  const total = data.students.length;
  const percent = total ? Math.round((counts.completed / total) * 100) : 0;
  return {counts, total, percent};
}


function persistActiveClass(){
  if(!activeClassId) return;
  const cls = store.classes.find(c=>c.id===activeClassId);
  if(!cls) return;
  cls.name = data.class.name || cls.name || "未命名班級";
  cls.data = data;
  persistStoreSafely();
}

function renderClassHome(){
  const list = document.getElementById("classCardList");
  if(!list) return;
  if(!store.classes.length){
    list.innerHTML = `<div class="class-empty">目前還沒有班級。<br>點選「新增班級」開始建立。</div>`;
    return;
  }

  list.innerHTML = store.classes.map(cls=>{
    const d = normalizeData(cls.data);
    const missing = d.records.filter(r=>r.status==="missing").length;
    const correction = d.records.filter(r=>r.status==="correction").length;
    const today = localDateString();
    const todayAssignments = d.assignments.filter(a=>a.date===today);
    const unfinishedAssignments = d.assignments.filter(a=>{
      // 與總覽「作業處理進度」一致：今天與未來的作業尚未進入批改流程。
      if(a.date >= today || a.dashboardArchived) return false;
      const related = d.records.filter(r=>r.assignmentId===a.id);
      if(!d.students.length) return true;
      const completedStudents = new Set(
        related.filter(r=>r.status==="completed").map(r=>r.studentId)
      );
      return completedStudents.size < d.students.length;
    });
    return `
      <article class="class-card" onclick="enterClass('${cls.id}')">
        <h3>${escapeHtml(cls.name)}</h3>
        <div class="item-sub">${d.students.length} 位學生</div>
        <div class="class-overview-stats">
          <div class="class-stat">
            <span>今日作業</span>
            <strong>${todayAssignments.length}</strong>
            <small>項</small>
          </div>
          <div class="class-stat attention">
            <span>尚未處理完</span>
            <strong>${unfinishedAssignments.length}</strong>
            <small>項</small>
          </div>
        </div>
        <div class="class-card-meta">
          ${missing ? `<span class="badge missing">缺交 ${missing}</span>`:""}
          ${correction ? `<span class="badge correction">待訂正 ${correction}</span>`:""}
          ${(!missing && !correction && !unfinishedAssignments.length) ? `<span class="badge clear">目前無待處理</span>`:""}
        </div>
        <div class="class-card-actions single-action" onclick="event.stopPropagation()">
          <button class="primary enter-class-btn" onclick="enterClass('${cls.id}')">進入班級</button>
        </div>
      </article>
    `;
  }).join("");
}

function openAddClass(){
  showModal("新增班級", `
    <form id="newClassForm" class="modal-form">
      <label><span>班級名稱</span><input id="newClassName" placeholder="例如：六年甲班" required></label>
      <div class="modal-actions">
        <button type="button" class="secondary" onclick="closeModal()">取消</button>
        <button class="primary" type="submit">建立班級</button>
      </div>
    </form>
  `);
  document.getElementById("newClassForm").addEventListener("submit", e=>{
    e.preventDefault();
    const name = document.getElementById("newClassName").value.trim();
    const classData = defaultData();
    classData.class.name = name;
    const cls = {
      id:uid("c"),
      name,
      createdAt:new Date().toISOString(),
      data:classData
    };
    store.classes.push(cls);
    persistStoreSafely();
    closeModal();
    renderClassHome();
    enterClass(cls.id);
  });
}


function openClassSettings(classId){
  const cls = store.classes.find(c=>c.id===classId);
  if(!cls) return;
  const d = normalizeData(cls.data);
  const rosterText = [...d.students]
    .sort((a,b)=>a.number-b.number)
    .map(s=>`${s.number} ${s.name}`)
    .join("\n");

  showModal("班級資料管理", `
    <form id="classSettingsForm" class="modal-form class-settings-form">
      <label>
        <span>班級名稱</span>
        <input id="homeClassNameInput" value="${escapeAttr(cls.name || "")}" required>
      </label>
      <label>
        <span>學生名單</span>
        <textarea id="homeStudentRosterInput" rows="12" placeholder="每行一位學生，例如：&#10;1 王小明&#10;2 李小華">${escapeHtml(rosterText)}</textarea>
      </label>

      <div class="settings-divider"></div>

      <div class="settings-block attendance-password-settings">
        <div>
          <div class="item-title">點名確認密碼</div>
          <div class="item-sub">完成點名及重新確認點名時必須輸入。預設為 1234，可設定 4～12 碼；眼睛圖示需按住才會顯示密碼。</div>
        </div>
        <div class="settings-field attendance-password-field"><label for="attendancePasswordSetting">教師點名密碼</label>
          <span class="password-peek-wrap"><input id="attendancePasswordSetting" type="password" minlength="4" maxlength="12" autocomplete="new-password" value="${escapeAttr(d.settings.attendancePassword||"1234")}" required>
            <button type="button" class="password-peek-button" aria-label="按住顯示密碼" title="按住顯示密碼" onpointerdown="showPasswordWhileHeld(event)" onpointerup="hidePasswordAfterHold(event)" onpointercancel="hidePasswordAfterHold(event)" onpointerleave="hidePasswordAfterHold(event)" oncontextmenu="event.preventDefault()">${passwordEyeIcon()}</button>
          </span>
        </div>
      </div>

      <div class="settings-divider"></div>

      <div class="settings-block homework-review-settings">
        <div>
          <div class="item-title">作業缺交自動判定時間</div>
          <div class="item-sub">批改日為作業日期的下一個實際上課日。到達指定時間後，尚未確認的作業自動標記為缺交；預設 12:00，每個班級獨立設定。</div>
        </div>
        <div class="settings-field homework-review-time-field">
          <label for="missingReviewTimeSetting">批改日判定時間（24 小時制）</label>
          <input id="missingReviewTimeSetting" type="time" value="${escapeAttr(missingReviewTime(d))}" required step="60">
        </div>
      </div>

      <div class="settings-divider"></div>

      <div class="settings-block page-lock-settings">
        <div>
          <div class="item-title">分頁密碼設定</div>
          <div class="item-sub">總覽固定開放；其餘分頁可個別啟用 4～12 碼密碼。重新進入班級或重新載入網頁後需再次解鎖。</div>
        </div>
        <div class="page-lock-list">
          ${Object.entries(PAGE_LOCK_LABELS).map(([page,label])=>{
            const lock=d.settings.pageLocks?.[page] || {enabled:false,password:""};
            return `<div class="page-lock-row">
              <label class="page-lock-toggle"><input type="checkbox" data-lock-enabled="${page}" ${lock.enabled?"checked":""}><span>${label}</span></label>
              <span class="password-peek-wrap"><input type="password" class="page-lock-password" data-lock-password="${page}" value="${escapeAttr(lock.password||"")}" minlength="4" maxlength="12" placeholder="4～12 碼" autocomplete="new-password" ${lock.enabled?"":"disabled"}>
                <button type="button" class="password-peek-button" aria-label="按住顯示密碼" title="按住顯示密碼" onpointerdown="showPasswordWhileHeld(event)" onpointerup="hidePasswordAfterHold(event)" onpointercancel="hidePasswordAfterHold(event)" onpointerleave="hidePasswordAfterHold(event)" oncontextmenu="event.preventDefault()">${passwordEyeIcon()}</button>
              </span>
            </div>`;
          }).join("")}
        </div>
        <div class="item-sub">此功能為本機介面存取保護，不等同伺服器端帳號權限或資料加密。</div>
      </div>

      <div class="settings-divider"></div>

      <div class="settings-block">
        <div>
          <div class="item-title">資料備份</div>
          <div class="item-sub">匯出或匯入這個班級的學生、作業與聯絡簿資料。</div>
        </div>
        <div class="settings-inline-actions">
          <button type="button" class="secondary" onclick="exportClassBackup('${classId}')">匯出 JSON</button>
          <label class="secondary file-button">
            匯入 JSON
            <input type="file" accept=".json,application/json" onchange="importClassBackup('${classId}', this.files[0]); this.value=''">
          </label>
        </div>
      </div>

      <div class="settings-divider"></div>

      <div class="settings-block danger-zone">
        <div>
          <div class="item-title">清除班級資料</div>
          <div class="item-sub">保留班級本身，但清除學生、作業、聯絡簿與追蹤紀錄。</div>
        </div>
        <button type="button" class="ghost-danger" onclick="clearClassFromHome('${classId}')">清除資料</button>
      </div>

      <div class="modal-actions">
        <button type="button" class="secondary" onclick="closeModal()">取消</button>
        <button class="primary" type="submit">儲存設定</button>
      </div>
    </form>
  `);

  document.querySelectorAll("[data-lock-enabled]").forEach(toggle=>{
    const page=toggle.dataset.lockEnabled;
    const password=document.querySelector(`[data-lock-password="${page}"]`);
    const sync=()=>{password.disabled=!toggle.checked;if(toggle.checked)password.focus();};
    toggle.addEventListener("change",sync);
  });

  document.getElementById("classSettingsForm").addEventListener("submit", e=>{
    e.preventDefault();
    const newName = document.getElementById("homeClassNameInput").value.trim();
    const roster = parseRoster(document.getElementById("homeStudentRosterInput").value);
    const oldByNumber = new Map(d.students.map(s=>[s.number,s]));
    const nextPageLocks={};
    for(const page of Object.keys(PAGE_LOCK_LABELS)){
      const enabled=document.querySelector(`[data-lock-enabled="${page}"]`).checked;
      const password=document.querySelector(`[data-lock-password="${page}"]`).value;
      if(enabled && (password.length<4 || password.length>12)){
        toast(`${PAGE_LOCK_LABELS[page]}密碼需為 4～12 碼`);
        document.querySelector(`[data-lock-password="${page}"]`).focus();
        return;
      }
      nextPageLocks[page]={enabled,password:enabled?password:""};
    }

    const attendancePassword=document.getElementById("attendancePasswordSetting").value;
    if(attendancePassword.length<4||attendancePassword.length>12){
      toast("點名確認密碼需為 4～12 碼");
      document.getElementById("attendancePasswordSetting").focus();
      return;
    }
    const reviewTime=document.getElementById("missingReviewTimeSetting").value;
    if(!isValidMissingReviewTime(reviewTime)){
      toast("請設定有效的缺交判定時間（HH:mm）");
      document.getElementById("missingReviewTimeSetting").focus();
      return;
    }
    d.class.name = newName;
    d.settings.missingReviewTime=reviewTime;
    d.settings.attendancePassword=attendancePassword;
    d.settings.pageLocks=nextPageLocks;
    d.students = roster.map(s=>{
      const old = oldByNumber.get(s.number);
      return {...(old||{}), id:old?.id || uid("s"), number:s.number, name:s.name};
    });

    // Ensure every assignment has a record for every current student.
    d.assignments.forEach(a=>{
      d.students.forEach(s=>{
        if(!d.records.some(r=>r.assignmentId===a.id && r.studentId===s.id)){
          d.records.push({assignmentId:a.id, studentId:s.id, status:"pending", note:""});
        }
      });
    });

    // Drop records belonging to students no longer in roster.
    const studentIds = new Set(d.students.map(s=>s.id));
    d.records = d.records.filter(r=>studentIds.has(r.studentId));
    d.attendance=(d.attendance||[]).filter(r=>studentIds.has(r.studentId));
    d.scores = Object.fromEntries(
      Object.entries(d.scores || {}).filter(([studentId])=>studentIds.has(studentId))
    );
    d.groups = (d.groups || []).map(g=>({
      ...g,
      studentIds:(g.studentIds || []).filter(studentId=>studentIds.has(studentId))
    }));

    cls.name = newName;
    cls.data = d;
    if(cls.id===activeClassId)data=d;
    updateAllClassesForDate(new Date());
    persistStoreSafely();
    closeModal();
    renderClassHome();
    toast("班級資料已儲存");
  });
}

function exportClassBackup(classId){
  const cls = store.classes.find(c=>c.id===classId);
  if(!cls) return;
  const payload = {
    app:"classroom-manager",
    version:APP_VERSION,
    backupDate:new Date().toISOString(),
    className:cls.name,
    data:normalizeData(cls.data)
  };
  const blob = new Blob([JSON.stringify(payload,null,2)], {type:"application/json"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${cls.name || "班級"}-作業追蹤備份-${localDateString()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

function isClassBackupData(obj){
  return obj && typeof obj==="object" &&
    Array.isArray(obj.students) && Array.isArray(obj.assignments) && Array.isArray(obj.records);
}
function importClassBackup(classId, file){
  if(!file) return;
  if(!store.classes.some(c=>c.id===classId)) return;
  // The target is fixed when the file is chosen; leaving the class home while the file is
  // being read cancels the import instead of applying it in a different context.
  const startedActiveClassId = activeClassId;
  const reader = new FileReader();
  reader.onload = async ()=>{
    let parsed;
    try{
      parsed = JSON.parse(reader.result);
    }catch(e){
      alert("匯入失敗：JSON 檔案格式不正確。");
      return;
    }
    if(activeClassId!==startedActiveClassId){
      alert(CLASS_SWITCHED_DURING_IMPORT_MESSAGE);
      return;
    }
    const cls = store.classes.find(c=>c.id===classId);
    if(!cls){
      alert("找不到要匯入的班級，已取消匯入；資料未變更。");
      return;
    }
    if(isMultiClassRescueFile(parsed)){
      alert(MULTI_CLASS_RESCUE_MESSAGE);
      return;
    }
    const source=parsed?.data||parsed;
    let incoming;
    try{
      if(!isClassBackupData(source)) throw new Error("not a class backup");
      incoming = normalizeData(source);
    }catch(e){
      alert(INVALID_CLASS_BACKUP_MESSAGE);
      return;
    }
    const backupName = parsed.className || incoming.class.name;
    if(!confirm(classImportConfirmMessage(cls.name, backupName))) return;
    if(!(await isCrossTabCoordinationAvailable()) && !confirm(NO_COORDINATION_IMPORT_MESSAGE)) return;
    if(activeClassId!==startedActiveClassId || !store.classes.includes(cls)){
      alert(CLASS_SWITCHED_DURING_IMPORT_MESSAGE);
      return;
    }
    let nextName=cls.name;
    if(parsed.className){
      nextName = parsed.className;
    }
    const saved = await commitClassImport(cls, incoming, nextName);
    finishClassImport(saved, ()=>{
      if(saved && activeClassId===startedActiveClassId) closeModal();
      if(activeClassId) renderPage(currentPage); else renderClassHome();
    }, "班級備份已匯入");
  };
  reader.readAsText(file);
}

function clearClassFromHome(classId){
  const cls = store.classes.find(c=>c.id===classId);
  if(!cls) return;
  if(!confirm(`確定要清除「${cls.name}」的所有班級資料嗎？`)) return;
  if(!confirm("再次確認：若沒有備份，清除後無法復原。")) return;
  const fresh = defaultData();
  fresh.class.name = cls.name;
  cls.data = fresh;
  persistStoreSafely();
  closeModal();
  renderClassHome();
  toast("班級資料已清除");
}

function openClassDataPanel(){
  if(!store.classes.length){
    toast("目前還沒有班級");
    return;
  }
  const options = store.classes
    .map(c=>`<button class="class-manage-row" onclick="openClassSettings('${c.id}')"><span>${escapeHtml(c.name)}</span><span>管理 ›</span></button>`)
    .join("");
  showModal("班級資料管理", `<div class="class-manage-list">${options}</div>`);
}

function enterClass(classId){
  const cls = store.classes.find(c=>c.id===classId);
  if(!cls) return;
  activeClassId = classId;
  unlockedPages = new Set();
  data = normalizeData(cls.data);
  data.class.name = cls.name || data.class.name;
  markPastPendingAssignmentsMissing(data);
  persistActiveClass();
  document.getElementById("classHome").classList.add("hidden");
  document.getElementById("workspace").classList.remove("hidden");
  setPage("dashboard");
}

function leaveClass(){
  if(reminderDisplayMode)toggleReminderDisplay(true);
  persistActiveClass();
  unmountSeatModule();
  stopNoiseMonitor();
  activeClassId = null;
  unlockedPages = new Set();
  document.getElementById("workspace").classList.add("hidden");
  document.getElementById("classHome").classList.remove("hidden");
  closeModal();
  renderClassHome();
}

function renameClass(classId){
  const cls = store.classes.find(c=>c.id===classId);
  if(!cls) return;
  const name = prompt("輸入新的班級名稱：", cls.name);
  if(name===null) return;
  const trimmed = name.trim();
  if(!trimmed) return;
  cls.name = trimmed;
  cls.data = normalizeData(cls.data);
  cls.data.class.name = trimmed;
  persistStoreSafely();
  renderClassHome();
}

function renderPage(page=currentPage){
  __lastRenderedDate=localDateString();
  const today=document.getElementById("todayText");if(today)today.textContent=formatToday();
  const header=document.getElementById("headerClassName");if(header)header.textContent=data.class.name||"Classroom Manager";
  switch(page){
    case "dashboard":
      {const name=document.getElementById("dashboardClassName");if(name)name.textContent=data.class.name||"尚未設定班級";}
      renderDashboard();renderTodayNotices();renderMemoSummary();break;
    case "assignments":renderAssignments();break;
    case "contactbook":renderContactBook();break;
    case "students":renderStudents();break;
    case "gradebook":renderGradebook();break;
    case "seats":renderSeats();break;
    case "scores":
      if(currentScoreMode==="individual")renderScores();
      else if(currentScoreMode==="group")renderGroupScores();
      else if(currentScoreMode==="lottery")renderLottery();
      else if(currentScoreMode==="timer")renderPomodoro();
      else if(currentScoreMode==="marquee")renderMarquee();
      else if(currentScoreMode==="noise")renderNoiseTool();
      break;
    case "settings":renderSettingsRoster();break;
  }
}
const PAGE_LOCK_LABELS={
  assignments:"作業",
  contactbook:"聯絡簿",
  students:"學生",
  gradebook:"成績",
  scores:"教室工具",
  seats:"座位"
};
let unlockedPages=new Set();

function pageLock(page){
  return data?.settings?.pageLocks?.[page] || {enabled:false,password:""};
}
function isPageLocked(page){
  const lock=pageLock(page);
  return page!=="dashboard" && Boolean(lock.enabled) && Boolean(lock.password) && !unlockedPages.has(page);
}
function requestPageUnlock(page){
  const lock=pageLock(page);
  const label=PAGE_LOCK_LABELS[page] || "此分頁";
  showModal(`${label}｜需要密碼`,`
    <form id="pageUnlockForm" class="modal-form page-unlock-form">
      <div class="page-lock-message">此分頁已啟用密碼保護。請輸入密碼後查看內容。</div>
      <label><span>密碼</span><input id="pageUnlockPassword" type="password" minlength="4" maxlength="12" autocomplete="off" inputmode="text" required></label>
      <div id="pageUnlockError" class="page-lock-error" aria-live="polite"></div>
      <div class="modal-actions">
        <button type="button" class="secondary" onclick="closeModal()">取消</button>
        <button class="primary" type="submit">解鎖</button>
      </div>
    </form>`);
  const input=document.getElementById("pageUnlockPassword");
  input?.focus();
  document.getElementById("pageUnlockForm").addEventListener("submit",e=>{
    e.preventDefault();
    const entered=input.value;
    if(entered!==lock.password){
      document.getElementById("pageUnlockError").textContent="密碼不正確，請重新輸入。";
      input.value="";
      input.focus();
      return;
    }
    unlockedPages.add(page);
    closeModal();
    setPage(page);
  });
}

function setPage(page){
  if(page!=="students" && reminderDisplayMode)toggleReminderDisplay(true);
  if(isPageLocked(page)){
    requestPageUnlock(page);
    return;
  }
  const previousPage=currentPage;
  if(previousPage==="seats" && page!=="seats") unmountSeatModule();
  currentPage = page;
  document.querySelectorAll(".page").forEach(el=>el.classList.toggle("active", el.id===page));
  document.querySelectorAll(".tab").forEach(el=>el.classList.toggle("active", el.dataset.page===page));
  if(page!=="scores") stopNoiseMonitor();
  renderPage(page);
}


let __lastRenderedReviewSlot = "";
function currentReviewSlot(now=new Date()){
  // Minute precision supports each class' independent HH:mm cutoff.
  return `${localDateString(now)}-${String(now.getHours()).padStart(2,"0")}:${String(now.getMinutes()).padStart(2,"0")}`;
}
function refreshForDateRollover(){
  const now=new Date();
  const slot=currentReviewSlot(now);
  if(slot===__lastRenderedReviewSlot)return;
  __lastRenderedReviewSlot=slot;
  const changed=updateAllClassesForDate(now);
  if(!changed)return;
  if(activeClassId)renderPage(currentPage);
  else renderClassHome();
}

function startDateRolloverGuards(){
  // 每分鐘檢查是否跨過班級自訂的批改時間；返回分頁時立即補檢。
  window.setInterval(refreshForDateRollover, 60000);

  // 第二層：從背景切回、重新聚焦時，立即檢查一次。
  document.addEventListener("visibilitychange", ()=>{
    if(document.visibilityState === "visible"){
      refreshForDateRollover();
    }else if(noiseActive){
      stopNoiseMonitor();
    }
  });
  window.addEventListener("focus", refreshForDateRollover);
}

function renderAll(){
  // v2.0.3：保留相容入口，但正式流程只繪製目前頁面。
  if(activeClassId) renderPage(currentPage);
  else renderClassHome();
}


function renderTodayNotices(){
  const area = document.getElementById("todayNoticeArea");
  if(!area) return;

  const today = localDateString();
  const tomorrowDate = new Date();
  tomorrowDate.setDate(tomorrowDate.getDate()+1);
  const tomorrow = [
    tomorrowDate.getFullYear(),
    String(tomorrowDate.getMonth()+1).padStart(2,"0"),
    String(tomorrowDate.getDate()).padStart(2,"0")
  ].join("-");

  const notices = [...(Array.isArray(data.notices) ? data.notices : []),...calendarNotices()];
  const todayNotices = notices.filter(n=>n.date===today);
  const tomorrowNotices = notices.filter(n=>n.date===tomorrow);

  const shortDate = dateString => {
    const [,month,day] = dateString.split("-");
    return `${Number(month)}/${Number(day)}`;
  };

  const noticeColumn = (label,dateString,items,kind) => `
    <div class="notice-day-column ${kind}">
      <div class="notice-day-head">
        <span class="notice-day-label">${label}</span>
        <span class="notice-day-date">${shortDate(dateString)}</span>
      </div>
      <div class="notice-day-list">
        ${items.length
          ? items.map(n=>`<div class="notice-line">${escapeHtml(n.text)}</div>`).join("")
          : `<div class="notice-empty">${label}無公告</div>`}
      </div>
    </div>
  `;

  area.innerHTML = `
    <div class="notice-preview-grid">
      ${noticeColumn("今日",today,todayNotices,"today")}
      ${noticeColumn("明日",tomorrow,tomorrowNotices,"tomorrow")}
    </div>
  `;
}


function memoDaysLeft(deadline){
  if(!deadline) return null;
  const [y,m,d]=deadline.split("-").map(Number);
  if(!y || !m || !d) return null;
  const target=new Date(y,m-1,d);
  const now=new Date();
  const today=new Date(now.getFullYear(),now.getMonth(),now.getDate());
  return Math.ceil((target-today)/86400000);
}

function memoDeadlineLabel(deadline){
  const left=memoDaysLeft(deadline);
  if(left===null) return "未設定截止日";
  if(left<0) return `已逾期 ${Math.abs(left)} 天`;
  if(left===0) return "今天截止";
  if(left===1) return "明天截止";
  return `剩 ${left} 天`;
}


function memoSortValue(memo){
  const left=memoDaysLeft(memo?.deadline);
  if(left===null) return [3, Number.POSITIVE_INFINITY];
  if(left<0) return [0, Math.abs(left)];
  if(left===0) return [1, 0];
  return [2, left];
}

function compareMemosByDeadline(a,b){
  const av=memoSortValue(a);
  const bv=memoSortValue(b);
  return av[0]-bv[0] || av[1]-bv[1] || (a.deadline || "9999-12-31").localeCompare(b.deadline || "9999-12-31") || (a.createdAt || "").localeCompare(b.createdAt || "");
}

function renderMemoSummary(){
  const list=document.getElementById("memoSummaryList");
  const count=document.getElementById("memoCount");
  if(!list || !count) return;
  const memos=[...(Array.isArray(data.memos) ? data.memos : [])]
    .filter(m=>String(m.text || "").trim())
    .sort(compareMemosByDeadline);
  count.textContent=`${memos.length} 項`;
  if(!memos.length){
    list.innerHTML=`<div class="memo-summary-empty">目前沒有備忘事項</div>`;
    return;
  }
  list.innerHTML=memos.slice(0,4).map(m=>`
    <div class="memo-summary-item">
      <button class="memo-complete-btn" type="button" onclick="completeMemo('${m.id}')" aria-label="完成並移除 ${escapeAttr(m.text)}" title="完成並移除">✓</button>
      <div class="memo-summary-main">
        <div class="memo-summary-text">${escapeHtml(m.text)}</div>
        <div class="memo-summary-deadline ${memoDaysLeft(m.deadline)<0 ? "overdue" : ""}">${escapeHtml(memoDeadlineLabel(m.deadline))}</div>
      </div>
    </div>
  `).join("") + (memos.length>4 ? `<div class="memo-summary-more">另有 ${memos.length-4} 項，請至「設定」查看</div>` : "");
}

function completeMemo(memoId){
  const memo=(data.memos || []).find(m=>m.id===memoId);
  if(!memo) return;
  if(!confirm(`「${memo.text}」已完成並從備忘錄移除嗎？`)) return;
  data.memos=(data.memos || []).filter(m=>m.id!==memoId);
  saveData();
  renderMemoSummary();
  toast("備忘事項已完成");
}

function addMemoFromSettings(){
  const deadline=document.getElementById("memoDeadline")?.value || "";
  const text=document.getElementById("memoText")?.value.trim() || "";
  if(!deadline || !text){ toast("請輸入備忘事項與截止日"); return; }
  if(!Array.isArray(data.memos)) data.memos=[];
  data.memos.push({id:uid("m"),deadline,text,createdAt:new Date().toISOString()});
  saveData();
  renderMemoSummary();
  closeModal();
  openNoticeMemo();
  toast("備忘事項已新增");
}

function editMemo(memoId){
  const memo=(data.memos || []).find(m=>m.id===memoId);
  if(!memo) return;
  showModal("編輯備忘錄",`
    <form id="editMemoForm" class="modal-form">
      <label><span>截止日</span><input type="date" id="editMemoDeadline" value="${escapeAttr(memo.deadline || localDateString())}" required></label>
      <label><span>事項</span><input id="editMemoText" value="${escapeAttr(memo.text || "")}" required></label>
      <div class="modal-actions">
        <button type="button" class="secondary" onclick="closeModal();openNoticeMemo()">取消</button>
        <button class="primary" type="submit">儲存</button>
      </div>
    </form>`);
  document.getElementById("editMemoForm").addEventListener("submit",e=>{
    e.preventDefault();
    const nextDeadline=document.getElementById("editMemoDeadline").value;
    const nextText=document.getElementById("editMemoText").value.trim();
    if(!nextDeadline || !nextText){ toast("請輸入備忘事項與截止日"); return; }
    memo.deadline=nextDeadline;
    memo.text=nextText;
    saveData(); closeModal(); renderMemoSummary(); openNoticeMemo();
    toast("備忘事項已更新");
  });
}

function deleteMemo(memoId){
  if(!confirm("確定要刪除這則備忘事項嗎？")) return;
  data.memos=(data.memos || []).filter(m=>m.id!==memoId);
  saveData(); closeModal(); renderMemoSummary(); openNoticeMemo();
}

function openNoticeMemo(){
  const notices=[...(data.notices || []),...calendarNotices()]
    .sort((a,b)=> b.date.localeCompare(a.date) || (b.createdAt || "").localeCompare(a.createdAt || ""));
  const memos=[...(data.memos || [])]
    .sort(compareMemosByDeadline);

  const noticeRows=notices.length ? notices.map(n=>`
    <article class="settings-item-card">
      <div class="settings-item-date"><span class="settings-item-date-label">顯示日</span>${formatDate(n.date)}</div>
      <div class="settings-item-body">
        <div class="settings-item-text">${escapeHtml(n.text)}</div>
      </div>
      <div class="settings-item-actions">
        ${n.calendarId?`<button class="secondary small-btn" type="button" onclick="editSchoolCalendar('${n.calendarId}')">編輯行事曆</button>`:`<button class="secondary small-btn" type="button" onclick="editNotice('${n.id}')">編輯</button><button class="ghost-danger small-btn" type="button" onclick="deleteNotice('${n.id}')">刪除</button>`}
      </div>
    </article>`).join("") : `<div class="settings-list-empty">目前還沒有公告。</div>`;

  const memoRows=memos.length ? memos.map(m=>`
    <article class="settings-item-card ${memoDaysLeft(m.deadline)<0 ? "is-overdue" : ""}">
      <div class="settings-item-date"><span class="settings-item-date-label">截止日</span>${formatDate(m.deadline)}</div>
      <div class="settings-item-body">
        <div class="settings-item-text">${escapeHtml(m.text)}</div>
        <div class="settings-item-status ${memoDaysLeft(m.deadline)<0 ? "memo-overdue-text" : ""}">${escapeHtml(memoDeadlineLabel(m.deadline))}</div>
      </div>
      <div class="settings-item-actions">
        <button class="secondary small-btn" type="button" onclick="editMemo('${m.id}')">編輯</button>
        <button class="ghost-danger small-btn" type="button" onclick="deleteMemo('${m.id}')">刪除</button>
      </div>
    </article>`).join("") : `<div class="settings-list-empty">目前還沒有備忘事項。</div>`;

  showModal("設定",`
    <div class="settings-hub settings-hub-polished">
      <section class="settings-panel">
        <div class="settings-panel-head">
          <div>
            <div class="settings-panel-kicker">ANNOUNCEMENT</div>
            <div class="settings-panel-title">公告設定</div>
            <div class="settings-panel-desc">指定日期的公告只會在當天顯示於總覽；勾選公告的行事曆項目也會同步顯示。</div>
          </div>
          <span class="settings-panel-count">${notices.length} 則</span>
        </div>

        <form id="newNoticeForm" class="settings-compose-card">
          <div class="settings-compose-grid">
            <label class="settings-field compact-field">
              <span>顯示日期</span>
              <input type="date" id="noticeDate" value="${localDateString()}" required>
            </label>
            <label class="settings-field">
              <span>公告內容</span>
              <input id="noticeText" placeholder="例如：藝術深耕" required>
            </label>
            <button class="primary settings-add-btn" type="submit">＋ 新增公告</button>
          </div>
        </form>

        <div class="settings-list-head">
          <span>已設定公告</span>
          <span>依日期由新到舊</span>
        </div>
        <div class="settings-item-list">${noticeRows}</div>
      </section>

      <section class="settings-panel memo-panel">
        <div class="settings-panel-head">
          <div>
            <div class="settings-panel-kicker">MEMO</div>
            <div class="settings-panel-title">備忘事項</div>
            <div class="settings-panel-desc">依截止日排序，越接近截止日期越靠上。</div>
          </div>
          <span class="settings-panel-count">${memos.length} 項</span>
        </div>

        <div class="settings-compose-card">
          <div class="settings-compose-grid">
            <label class="settings-field compact-field">
              <span>截止日</span>
              <input type="date" id="memoDeadline" value="${localDateString()}" required>
            </label>
            <label class="settings-field">
              <span>事項</span>
              <input id="memoText" placeholder="例如：作業抽查" required>
            </label>
            <button class="primary settings-add-btn" type="button" onclick="addMemoFromSettings()">＋ 新增備忘</button>
          </div>
        </div>

        <div class="settings-list-head">
          <span>待辦事項</span>
          <span>依截止日排序</span>
        </div>
        <div class="settings-item-list">${memoRows}</div>
      </section>
    </div>`);

  document.getElementById("newNoticeForm").addEventListener("submit",e=>{
    e.preventDefault();
    const date=document.getElementById("noticeDate").value;
    const text=document.getElementById("noticeText").value.trim();
    if(!date || !text){ toast("請輸入公告日期與內容"); return; }
    if(!Array.isArray(data.notices)) data.notices=[];
    data.notices.push({id:uid("n"),date,text,createdAt:new Date().toISOString()});
    saveData(); closeModal(); renderTodayNotices(); openNoticeMemo();
    toast("公告已新增");
  });
}

function editNotice(noticeId){
  if(String(noticeId).startsWith("calendar-")){editSchoolCalendar(String(noticeId).slice(9));return;}
  const notice=(data.notices || []).find(n=>n.id===noticeId);
  if(!notice) return;
  showModal("編輯公告",`
    <form id="editNoticeForm" class="modal-form">
      <label>
        <span>顯示日期</span>
        <input type="date" id="editNoticeDate" value="${escapeAttr(notice.date || localDateString())}" required>
      </label>
      <label>
        <span>注意事項</span>
        <input id="editNoticeText" value="${escapeAttr(notice.text || "")}" required>
      </label>
      <div class="modal-actions">
        <button type="button" class="secondary" onclick="closeModal();openNoticeMemo()">取消</button>
        <button class="primary" type="submit">儲存</button>
      </div>
    </form>
  `);

  document.getElementById("editNoticeForm").addEventListener("submit",e=>{
    e.preventDefault();
    const nextDate=document.getElementById("editNoticeDate").value;
    const nextText=document.getElementById("editNoticeText").value.trim();
    if(!nextDate || !nextText){ toast("請輸入公告日期與內容"); return; }
    notice.date=nextDate;
    notice.text=nextText;
    saveData();
    closeModal();
    renderTodayNotices();
    openNoticeMemo();
    toast("公告已更新");
  });
}

function deleteNotice(noticeId){
  if(String(noticeId).startsWith("calendar-")){deleteSchoolCalendar(String(noticeId).slice(9));return;}
  const notice=(data.notices || []).find(n=>n.id===noticeId);
  if(!notice) return;
  if(!confirm(`確定要刪除 ${formatDate(notice.date)} 的這則公告嗎？`)) return;
  data.notices=(data.notices || []).filter(n=>n.id!==noticeId);
  saveData();
  closeModal();
  renderTodayNotices();
  openNoticeMemo();
}

function renderDashboard(){
  const missing = data.records.filter(r=>r.status==="missing");
  const correction = data.records.filter(r=>r.status==="correction");
  document.getElementById("missingCount").textContent = missing.length;
  document.getElementById("missingPeople").textContent = `${new Set(missing.map(r=>r.studentId)).size} 人`;
  document.getElementById("correctionCount").textContent = correction.length;
  document.getElementById("correctionPeople").textContent = `${new Set(correction.map(r=>r.studentId)).size} 人`;

  const today = localDateString();
  const activeAssignments = [...data.assignments]
    // 作業於隔天才進入「作業處理進度」：只顯示今天以前的作業。
    .filter(a=>!a.dashboardArchived && a.date < today)
    .sort((a,b)=> b.date.localeCompare(a.date) || (b.createdAt || "").localeCompare(a.createdAt || ""));
  const target = document.getElementById("recentAssignments");
  if(!activeAssignments.length){
    target.innerHTML = `<div class="empty cheerful">🎉 目前沒有需要追蹤的作業，全部處理完畢！</div>`;
  }else{
    target.innerHTML = activeAssignments.map(a=>dashboardAssignmentHtml(a)).join("");
  }

  // 「近期繳交狀況」：今天新出的作業隔天才進入批改流程。
  // 從今天以前、尚未自總覽封存的作業中，找出最近一個作業日期，
  // 並把該日期的所有作業直接展開成學生狀態管理介面。
  const submissionTarget = document.getElementById("submissionOverview");
  const eligibleForSubmission = [...data.assignments]
    .filter(a=>!a.dashboardArchived && a.date < today)
    .sort((a,b)=>b.date.localeCompare(a.date) || (b.createdAt || "").localeCompare(a.createdAt || ""));
  const latestSubmissionDate = eligibleForSubmission[0]?.date || "";
  const latestAssignments = latestSubmissionDate
    ? eligibleForSubmission.filter(a=>a.date===latestSubmissionDate)
    : [];

  const hint = document.getElementById("submissionOverviewHint");
  if(hint){
    hint.textContent = latestSubmissionDate
      ? `${formatDate(latestSubmissionDate)}｜最近一批應批改作業，可直接修改學生狀態`
      : "目前沒有今天以前、需要批改的作業";
  }
  if(!submissionTarget) return;
  if(!latestAssignments.length){
    submissionTarget.innerHTML = `<div class="empty cheerful">🎉 目前沒有需要批改的作業。</div>`;
  }else{
    submissionTarget.innerHTML = latestAssignments.map(a=>submissionOverviewHtml(a)).join("");
  }
}


function submissionOverviewHtml(a){
  const {counts:c,total,percent}=assignmentProgress(a.id);
  const students=assignmentSortedStudents();
  return `
    <article class="submission-overview-card">
      <div class="submission-overview-title">
        <div>
          <div class="item-title">${escapeHtml(a.title)}</div>
          <div class="item-sub">${formatDate(a.date)} · 完成 ${c.completed} / ${total}</div>
        </div>
        <div class="rate-pill ${percent===100 ? "done" : ""}">${percent}%</div>
      </div>
      <div class="submission-student-grid ${assignmentStudentSortMode==="group"?"grouped":""}">
        ${assignmentStudentSortMode==="group"
          ? (()=>{const buckets=[];students.forEach(s=>{const g=assignmentGroupForStudent(s.id),key=g?.id||"ungrouped";let b=buckets.find(x=>x.key===key);if(!b){b={key,label:g?.name||"未分組",students:[]};buckets.push(b)}b.students.push(s)});return buckets.map(b=>`<section class="submission-group-section"><div class="assignment-group-heading">${escapeHtml(b.label)}</div><div class="submission-group-cells">${b.students.map(s=>{const r=ensureRecord(a.id,s.id);return `<label class="submission-student-cell"><span class="submission-student-name">${escapeHtml(String(s.number).padStart(2,"0"))} ${escapeHtml(s.name)}</span><select class="status-select ${r.status}" aria-label="${escapeAttr(s.name)}的作業狀態" onchange="setStatus('${a.id}','${s.id}',this)">${STATUS_ORDER.map(status=>`<option value="${status}" ${r.status===status?"selected":""}>${STATUS_LABEL[status]}</option>`).join("")}</select></label>`}).join("")}</div></section>`).join("")})()
          : students.map(s=>{const r=ensureRecord(a.id,s.id);return `<label class="submission-student-cell"><span class="submission-student-name">${escapeHtml(String(s.number).padStart(2,"0"))} ${escapeHtml(s.name)}</span><select class="status-select ${r.status}" aria-label="${escapeAttr(s.name)}的作業狀態" onchange="setStatus('${a.id}','${s.id}',this)">${STATUS_ORDER.map(status=>`<option value="${status}" ${r.status===status?"selected":""}>${STATUS_LABEL[status]}</option>`).join("")}</select></label>`}).join("")}
      </div>
    </article>`;
}

function dashboardAssignmentHtml(a){
  const {counts:c, total, percent} = assignmentProgress(a.id);
  return `
    <div class="progress-card clickable" onclick="openAssignment('${a.id}')">
      <div class="progress-card-top">
        <div class="item-main">
          <div class="item-title">${escapeHtml(a.title)}</div>
          <div class="item-sub">${formatDate(a.date)}</div>
        </div>
        <div class="rate-pill ${percent===100 ? "done" : ""}">${percent}%</div>
      </div>
      <div class="progress-track progress-track-segmented" aria-label="完成 ${c.completed}、待訂正 ${c.correction}、缺交 ${c.missing}，共 ${total} 人">
        <div class="progress-segment progress-fill" style="width:${total ? (c.completed / total) * 100 : 0}%"></div>
        <div class="progress-segment progress-correction" style="width:${total ? (c.correction / total) * 100 : 0}%"></div>
        <div class="progress-segment progress-missing" style="width:${total ? (c.missing / total) * 100 : 0}%"></div>
      </div>
      <div class="progress-meta">
        <span>完成 ${c.completed} / ${total}</span>
        <span>${c.missing ? `缺交 ${c.missing}` : "無缺交"} · ${c.correction ? `待訂正 ${c.correction}` : "無待訂正"}</span>
      </div>
    </div>`;
}

function assignmentCardHtml(a){
  const c = assignmentCounts(a.id);
  return `
    <div class="item-card clickable" onclick="openAssignment('${a.id}')">
      <div class="item-main">
        <div class="item-title">${escapeHtml(a.title)}</div>
        <div class="item-sub">${formatDate(a.date)}</div>
        <div class="assignment-summary">
          ${c.missing ? `<span class="badge missing">缺交 ${c.missing}</span>`:""}
          ${c.correction ? `<span class="badge correction">待訂正 ${c.correction}</span>`:""}
          ${c.completed ? `<span class="badge completed">完成 ${c.completed}</span>`:""}
          ${c.pending ? `<span class="badge pending">未確認 ${c.pending}</span>`:""}
        </div>
      </div>
      <span>›</span>
    </div>`;
}

let assignmentFilterSyncedDay="";
let contactFilterSyncedDay="";

function syncPageDateFilter(input,kind){
  if(!input)return;
  const today=localDateString();
  const last=kind==="assignment"?assignmentFilterSyncedDay:contactFilterSyncedDay;
  if(!input.value||last!==today){
    input.value=today;
    if(kind==="assignment")assignmentFilterSyncedDay=today;
    else contactFilterSyncedDay=today;
  }
}

function renderAssignments(){
  const input = document.getElementById("assignmentDateFilter");
  syncPageDateFilter(input,"assignment");

  // v2.88: 兼容舊版或匯入資料缺少 createdAt 的同日作業。
  let items = [...data.assignments].sort((a,b)=> String(b.date||"").localeCompare(String(a.date||"")) || String(b.createdAt||"").localeCompare(String(a.createdAt||"")));
  const keyword=(document.getElementById("assignmentKeyword")?.value||"").trim().toLocaleLowerCase();
  const start=document.getElementById("assignmentSearchStart")?.value||"";
  const end=document.getElementById("assignmentSearchEnd")?.value||"";
  const searching=Boolean(keyword||start||end);
  const invalidRange=Boolean(start&&end&&start>end);
  const hint=document.getElementById("assignmentSearchHint");
  if(hint)hint.textContent=invalidRange?"起始日期不能晚於結束日期。":searching?"正在搜尋符合條件的作業（不受上方單日篩選限制）。":"未設定搜尋條件時，依上方日期顯示作業。";
  if(invalidRange){
    items=[];
  }else if(searching){
    items=items.filter(a=>(!keyword||String(a.title||"").toLocaleLowerCase().includes(keyword))&&(!start||a.date>=start)&&(!end||a.date<=end));
  }else if(!showAllAssignmentsMode){
    items=items.filter(a=>a.date===input.value);
  }
  const list = document.getElementById("assignmentList");
  if(!items.length){
    list.innerHTML = `<div class="empty">${invalidRange?"請調整搜尋日期範圍，起始日期不能晚於結束日期。":searching?"找不到符合搜尋條件的作業。":showAllAssignmentsMode?"尚未建立任何作業。":"這一天尚未建立作業。"}</div>`;
  }else{
    list.innerHTML = items.map(a=>assignmentCardHtml(a)).join("");
  }
}


function renderContactBook(){
  const input = document.getElementById("contactDateFilter");
  if(!input) return;
  syncPageDateFilter(input,"contact");

  let items = [...data.contactItems].sort((a,b)=> b.date.localeCompare(a.date) || (a.order??0)-(b.order??0) || a.createdAt.localeCompare(b.createdAt));
  if(!showAllContactItemsMode){
    items = items.filter(i=>i.date===input.value);
  }

  const list = document.getElementById("contactItemList");
  if(!items.length){
    list.innerHTML = `<div class="empty">${showAllContactItemsMode ? "尚未建立任何聯絡事項。" : "這一天尚未建立聯絡事項。"}</div>`;
    return;
  }

  list.innerHTML = items.map(i=>{
    const linked = i.assignmentId && data.assignments.some(a=>a.id===i.assignmentId);
    return `
      <div class="contact-card">
        <div class="contact-card-main">
          <div class="contact-date">${formatDate(i.date)} <span class="contact-order-label">第 ${contactOrderIndex(i)+1} 項</span></div>
          <div class="item-title">${escapeHtml(i.title)}</div>
          ${i.note ? `<div class="item-sub">${escapeHtml(i.note)}</div>` : ""}
        </div>
        <div class="contact-actions">
          <label class="assignment-toggle">
            <input type="checkbox" ${i.trackAsAssignment && linked ? "checked" : ""}
              onchange="toggleContactAssignment('${i.id}', this.checked, this)" />
            <span>登錄到作業</span>
          </label>
          ${linked ? `<button class="secondary small-btn" onclick="openAssignment('${i.assignmentId}')">查看作業</button>` : ""}
          <button class="secondary small-btn" onclick="editContactItem('${i.id}')">編輯</button>
          <button class="secondary small-btn contact-move-btn" onclick="moveContactItem('${i.id}',-1)" ${contactOrderIndex(i)===0?"disabled":""} title="往前移">↑</button>
          <button class="secondary small-btn contact-move-btn" onclick="moveContactItem('${i.id}',1)" ${contactOrderIndex(i)===contactItemsForDate(i.date).length-1?"disabled":""} title="往後移">↓</button>
          <button class="ghost-danger small-btn" onclick="deleteContactItem('${i.id}')">刪除</button>
        </div>
      </div>`;
  }).join("");
}

function contactItemsForDate(date){
  return data.contactItems.filter(i=>i.date===date).sort((a,b)=>(a.order??0)-(b.order??0)||a.createdAt.localeCompare(b.createdAt));
}
function normalizeContactOrder(date){
  contactItemsForDate(date).forEach((item,index)=>item.order=index);
}
function contactOrderIndex(item){return Math.max(0,contactItemsForDate(item.date).findIndex(i=>i.id===item.id))}
function moveContactItem(contactId,direction){
  const item=data.contactItems.find(i=>i.id===contactId);if(!item)return;
  const items=contactItemsForDate(item.date),index=items.findIndex(i=>i.id===contactId),target=index+direction;
  if(index<0||target<0||target>=items.length)return;
  [items[index].order,items[target].order]=[items[target].order??target,items[index].order??index];
  normalizeContactOrder(item.date);saveData();renderContactBook();
}
function editContactItem(contactId){
  const item=data.contactItems.find(i=>i.id===contactId);if(!item)return;
  showModal("編輯聯絡事項",`
    <form id="editContactItemForm" class="modal-form">
      <label><span>日期</span><input type="date" id="editContactDate" value="${escapeAttr(item.date)}" required></label>
      <label><span>事項</span><input id="editContactTitle" value="${escapeAttr(item.title)}" required></label>
      <label><span>補充說明</span><input id="editContactNote" value="${escapeAttr(item.note||"")}" placeholder="選填"></label>
      <div class="modal-actions"><button type="button" class="secondary" onclick="closeModal()">取消</button><button class="primary" type="submit">儲存修改</button></div>
    </form>`);
  document.getElementById("editContactItemForm").addEventListener("submit",e=>{
    e.preventDefault();const oldDate=item.date,newDate=document.getElementById("editContactDate").value;
    item.date=newDate;item.title=document.getElementById("editContactTitle").value.trim();item.note=document.getElementById("editContactNote").value.trim();
    if(!item.title){toast("請輸入聯絡事項");return}
    const linked=data.assignments.find(a=>a.id===item.assignmentId);
    if(linked){linked.date=item.date;linked.title=item.title}
    if(oldDate!==newDate){normalizeContactOrder(oldDate);item.order=contactItemsForDate(newDate).filter(i=>i.id!==item.id).length}
    normalizeContactOrder(newDate);saveData();closeModal();renderContactBook();renderAssignments();renderDashboard();toast("聯絡事項已更新");
  });
}

function contactDraftRowHtml(index){
  return `
    <div class="contact-draft-row" data-contact-row>
      <div class="contact-draft-number">${index + 1}</div>
      <div class="contact-draft-fields">
        <label>
          <span>事項</span>
          <input class="contact-draft-title" placeholder="例如：數學習作 P.42" required>
        </label>
        <label>
          <span>補充說明</span>
          <input class="contact-draft-note" placeholder="選填">
        </label>
        <label class="check-row contact-track-row">
          <input type="checkbox" class="contact-draft-track">
          <span>登錄到作業</span>
        </label>
      </div>
      <button type="button" class="contact-row-remove" title="移除此項" onclick="removeContactDraftRow(this)">×</button>
    </div>
  `;
}

function refreshContactDraftNumbers(){
  const rows = [...document.querySelectorAll("[data-contact-row]")];
  rows.forEach((row,index)=>{
    const num = row.querySelector(".contact-draft-number");
    if(num) num.textContent = index + 1;
    const remove = row.querySelector(".contact-row-remove");
    if(remove) remove.style.visibility = rows.length === 1 ? "hidden" : "visible";
  });
}

function addContactDraftRow(){
  const list = document.getElementById("contactDraftList");
  if(!list) return;
  const holder = document.createElement("div");
  holder.innerHTML = contactDraftRowHtml(list.querySelectorAll("[data-contact-row]").length).trim();
  list.appendChild(holder.firstElementChild);
  refreshContactDraftNumbers();
  const inputs = list.querySelectorAll(".contact-draft-title");
  inputs[inputs.length - 1]?.focus();
}

function removeContactDraftRow(button){
  const row = button.closest("[data-contact-row]");
  if(!row) return;
  const rows = document.querySelectorAll("[data-contact-row]");
  if(rows.length <= 1) return;
  row.remove();
  refreshContactDraftNumbers();
}

function openNewContactItem(){
  showModal(
    "新增聯絡事項",
    `
      <form id="newContactItemForm" class="modal-form contact-batch-form">
        <label class="contact-date-field">
          <span>日期</span>
          <input type="date" id="contactNewDate" value="${localDateString()}" required>
        </label>

        <div id="contactDraftList" class="contact-draft-list">
          ${contactDraftRowHtml(0)}
        </div>

        <button type="button" class="add-contact-row-btn" onclick="addContactDraftRow()">
          <span class="plus-symbol">＋</span>
          <span>新增一項</span>
        </button>

        <div class="modal-actions">
          <button type="button" class="secondary" onclick="closeModal()">取消</button>
          <button class="primary" type="submit">儲存聯絡簿</button>
        </div>
      </form>
    `
  );

  refreshContactDraftNumbers();

  document.getElementById("newContactItemForm").addEventListener("submit", e=>{
    e.preventDefault();
    const date = document.getElementById("contactNewDate").value;
    const rows = [...document.querySelectorAll("[data-contact-row]")];
    const drafts = rows.map(row=>({
      title:row.querySelector(".contact-draft-title").value.trim(),
      note:row.querySelector(".contact-draft-note").value.trim(),
      trackAsAssignment:row.querySelector(".contact-draft-track").checked
    })).filter(x=>x.title);

    if(!drafts.length){
      toast("請至少輸入一項聯絡事項");
      return;
    }

    if(drafts.some(x=>x.trackAsAssignment) && !data.students.length){
      toast("要登錄為作業前，請先到班級首頁的「班級資料管理」建立學生名單");
      return;
    }

    drafts.forEach(draft=>{
      const item = {
        id:uid("c"),
        date,
        title:draft.title,
        note:draft.note,
        subject:"",
        trackAsAssignment:draft.trackAsAssignment,
        assignmentId:null,
        order:contactItemsForDate(date).length,
        createdAt:new Date().toISOString()
      };
      if(item.trackAsAssignment){
        const assignment = createAssignmentFromContact(item);
        item.assignmentId = assignment.id;
      }
      data.contactItems.push(item);
    });

    const contactFilter = document.getElementById("contactDateFilter");
    if(contactFilter){
      contactFilter.value = date;
      contactFilterSyncedDay = localDateString();
    }
    showAllContactItemsMode = false;
    const allContactBtn = document.getElementById("showAllContactItems");
    if(allContactBtn) allContactBtn.textContent = "顯示全部";

    saveData();
    closeModal();
    renderContactBook();

    const trackedCount = drafts.filter(x=>x.trackAsAssignment).length;
    toast(trackedCount
      ? `已新增 ${drafts.length} 項，其中 ${trackedCount} 項同步到作業`
      : `已新增 ${drafts.length} 項聯絡事項`);
  });
}

function createAssignmentFromContact(item){
  const assignment = {
    id:uid("a"),
    date:item.date,
    subject:"",
    title:item.title,
    createdAt:new Date().toISOString(),
    dashboardArchived:false,
    sourceContactId:item.id
  };
  data.assignments.push(assignment);
  data.students.forEach(s=>{
    data.records.push({assignmentId:assignment.id, studentId:s.id, status:"pending", note:""});
  });
  applyAttendanceForAssignment(assignment);
  markPastPendingAssignmentsMissing(data);
  return assignment;
}

function toggleContactAssignment(contactId, checked, checkbox){
  const item = data.contactItems.find(i=>i.id===contactId);
  if(!item) return;

  if(checked){
    if(!data.students.length){
      checkbox.checked = false;
      toast("請先到設定建立學生名單");
      return;
    }
    if(!item.assignmentId || !data.assignments.some(a=>a.id===item.assignmentId)){
      const assignment = createAssignmentFromContact(item);
      item.assignmentId = assignment.id;
    }
    item.trackAsAssignment = true;
    saveData();
    toast("已同步到作業追蹤");
    return;
  }

  const linkedAssignment = data.assignments.find(a=>a.id===item.assignmentId);
  if(linkedAssignment){
    const hasProgress = data.records.some(r=>r.assignmentId===linkedAssignment.id && r.status!=="pending");
    const message = hasProgress
      ? `這筆連動作業已經有學生追蹤紀錄。\n\n取消「登錄到作業」會刪除該作業及其所有學生狀態，確定要繼續嗎？`
      : `確定取消這筆聯絡事項的作業追蹤嗎？\n\n對應作業會從作業頁移除。`;
    if(!confirm(message)){
      checkbox.checked = true;
      return;
    }
    data.assignments = data.assignments.filter(a=>a.id!==linkedAssignment.id);
    data.records = data.records.filter(r=>r.assignmentId!==linkedAssignment.id);
  }
  item.trackAsAssignment = false;
  item.assignmentId = null;
  saveData();
  toast("已取消作業追蹤");
}

function deleteContactItem(contactId){
  const item = data.contactItems.find(i=>i.id===contactId);
  if(!item) return;
  const linkedAssignment = data.assignments.find(a=>a.id===item.assignmentId);
  let message = "確定要刪除這筆聯絡事項嗎？";
  if(linkedAssignment) message += "\n\n它目前有連動作業，連動作業與學生追蹤紀錄也會一起刪除。";
  if(!confirm(message)) return;
  if(linkedAssignment){
    data.assignments = data.assignments.filter(a=>a.id!==linkedAssignment.id);
    data.records = data.records.filter(r=>r.assignmentId!==linkedAssignment.id);
  }
  data.contactItems = data.contactItems.filter(i=>i.id!==contactId);
  normalizeContactOrder(item.date);
  saveData();
  toast("聯絡事項已刪除");
}



let currentScoreMode = "individual";

function setScoreMode(mode){
  if(currentScoreMode==="noise"&&mode!=="noise")stopNoiseMonitor();
  currentScoreMode = mode;
  document.querySelectorAll(".score-mode-tab").forEach(btn=>{
    btn.classList.toggle("active", btn.dataset.scoreMode===mode);
  });
  document.getElementById("individualScorePanel")?.classList.toggle("hidden", mode!=="individual");
  document.getElementById("groupScorePanel")?.classList.toggle("hidden", mode!=="group");
  document.getElementById("lotteryPanel")?.classList.toggle("hidden", mode!=="lottery");
  document.getElementById("timerPanel")?.classList.toggle("hidden", mode!=="timer");
  document.getElementById("marqueePanel")?.classList.toggle("hidden", mode!=="marquee");
  document.getElementById("noisePanel")?.classList.toggle("hidden", mode!=="noise");
  if(mode!=="noise") stopNoiseMonitor();
  if(mode==="group") renderGroupScores();
  if(mode==="lottery") renderLottery();
  if(mode==="timer") renderPomodoro();
  if(mode==="marquee") renderMarquee();
  if(mode==="noise") renderNoiseTool();
}


// v3.18 classroom tools: lottery + pomodoro
let lotteryDrawnIds = [];
let lotteryLastStudentId = null;
let lotteryClassId = null;
let lotteryMode = "without-replacement";

function ensureLotteryClass(){
  if(lotteryClassId === activeClassId) return;
  lotteryClassId = activeClassId;
  lotteryDrawnIds = [];
  lotteryLastStudentId = null;
}

function resetLottery(){
  ensureLotteryClass();
  lotteryDrawnIds = [];
  lotteryLastStudentId = null;
  renderLottery();
}

function drawRandomStudent(){
  ensureLotteryClass();
  const students = [...data.students].sort((a,b)=>Number(a.number)-Number(b.number));
  if(!students.length){
    toast("請先建立學生名單");
    return;
  }
  const validIds = new Set(students.map(s=>s.id));
  lotteryDrawnIds = lotteryDrawnIds.filter(id=>validIds.has(id));

  let pool;
  if(lotteryMode==="with-replacement"){
    // 抽後放回：每一次都從完整學生名單重新抽取，同一人可重複出現。
    pool=students;
  }else{
    pool=students.filter(s=>!lotteryDrawnIds.includes(s.id));
    if(!pool.length){
      toast("本輪已全部抽完，請先重置抽籤");
      return;
    }
  }

  const picked=pool[Math.floor(Math.random()*pool.length)];
  lotteryDrawnIds.push(picked.id);
  lotteryLastStudentId=picked.id;
  renderLottery();
}

function renderLottery(){
  const stage=document.getElementById("lotteryStage");
  if(!stage) return;
  ensureLotteryClass();
  const students=[...data.students].sort((a,b)=>Number(a.number)-Number(b.number));
  const validIds=new Set(students.map(s=>s.id));
  lotteryDrawnIds=lotteryDrawnIds.filter(id=>validIds.has(id));
  if(lotteryLastStudentId && !validIds.has(lotteryLastStudentId)) lotteryLastStudentId=null;

  document.querySelectorAll(".lottery-mode-btn").forEach(btn=>{
    btn.classList.toggle("active",btn.dataset.lotteryMode===lotteryMode);
  });
  const desc=document.getElementById("lotteryDescription");
  const remainingEl=document.getElementById("lotteryRemaining");
  const countEl=document.getElementById("lotteryDrawnCount");
  if(lotteryMode==="with-replacement"){
    if(desc) desc.textContent="每次都從全班重新抽取，抽過的學生仍可能再次被抽到。";
    if(remainingEl) remainingEl.textContent=`全班 ${students.length} 人`;
    if(countEl) countEl.textContent=`已抽 ${lotteryDrawnIds.length} 次`;
  }else{
    const uniqueDrawn=new Set(lotteryDrawnIds).size;
    const remaining=Math.max(0,students.length-uniqueDrawn);
    if(desc) desc.textContent="本輪採不重複抽取，抽完後可重置重新開始。";
    if(remainingEl) remainingEl.textContent=`${remaining} 人待抽`;
    if(countEl) countEl.textContent=`已抽 ${uniqueDrawn} 人`;
  }

  const last=students.find(s=>s.id===lotteryLastStudentId);
  stage.innerHTML=last
    ? `<div class="lottery-result"><span>${String(last.number).padStart(2,"0")} 號</span><strong>${escapeHtml(last.name)}</strong></div>`
    : students.length
      ? `<div class="lottery-placeholder">按下「抽一位」開始</div>`
      : `<div class="lottery-placeholder">尚未建立學生名單</div>`;

  const history=document.getElementById("lotteryHistory");
  if(history){
    const drawn=[...lotteryDrawnIds].reverse().map(id=>students.find(s=>s.id===id)).filter(Boolean);
    history.innerHTML=drawn.length
      ? drawn.map((s,i)=>`<div class="lottery-history-item"><span>${lotteryDrawnIds.length-i}</span><b>${String(s.number).padStart(2,"0")} 號</b><span>${escapeHtml(s.name)}</span></div>`).join("")
      : `<div class="empty compact">本輪尚未抽出學生</div>`;
  }
  const drawBtn=document.getElementById("drawStudentBtn");
  if(drawBtn){
    const noRemaining=lotteryMode==="without-replacement" && students.length>0 && new Set(lotteryDrawnIds).size>=students.length;
    drawBtn.disabled=!students.length || noRemaining;
  }
}

let pomodoroDurationSec=25*60;
let pomodoroRemainingSec=25*60;
let pomodoroRunning=false;
let pomodoroEndAt=null;
let pomodoroInterval=null;
let pomodoroLabel="專注時間";

function formatTimer(seconds){
  const safe=Math.max(0,Math.ceil(seconds));
  const m=Math.floor(safe/60);
  const s=safe%60;
  return `${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
}

function stopPomodoroInterval(){
  if(pomodoroInterval){
    clearInterval(pomodoroInterval);
    pomodoroInterval=null;
  }
}

function syncPomodoroRemaining(){
  if(pomodoroRunning && pomodoroEndAt){
    pomodoroRemainingSec=Math.max(0,Math.ceil((pomodoroEndAt-Date.now())/1000));
    if(pomodoroRemainingSec<=0){
      pomodoroRunning=false;
      pomodoroEndAt=null;
      stopPomodoroInterval();
      toast(`${pomodoroLabel}結束`);
    }
  }
}

function renderPomodoro(){
  const display=document.getElementById("timerDisplay");
  if(!display) return;
  syncPomodoroRemaining();
  display.textContent=formatTimer(pomodoroRemainingSec);
  const label=document.getElementById("timerLabel");
  const status=document.getElementById("timerStatus");
  const startBtn=document.getElementById("timerStartPauseBtn");
  if(label) label.textContent=pomodoroLabel;
  if(status) status.textContent=pomodoroRunning ? "倒數中" : (pomodoroRemainingSec===0 ? "時間到" : "準備開始");
  if(startBtn) startBtn.textContent=pomodoroRunning ? "暫停" : (pomodoroRemainingSec===0 ? "重新開始" : "開始");
}

function setPomodoroDuration(minutes,labelText){
  const min=Math.max(1,Math.min(180,Number(minutes)||1));
  pomodoroDurationSec=Math.round(min*60);
  pomodoroRemainingSec=pomodoroDurationSec;
  pomodoroLabel=labelText || `自訂 ${min} 分鐘`;
  pomodoroRunning=false;
  pomodoroEndAt=null;
  stopPomodoroInterval();
  renderPomodoro();
}

function togglePomodoro(){
  syncPomodoroRemaining();
  if(pomodoroRunning){
    pomodoroRunning=false;
    pomodoroEndAt=null;
    stopPomodoroInterval();
  }else{
    if(pomodoroRemainingSec<=0) pomodoroRemainingSec=pomodoroDurationSec;
    pomodoroRunning=true;
    pomodoroEndAt=Date.now()+pomodoroRemainingSec*1000;
    stopPomodoroInterval();
    pomodoroInterval=setInterval(renderPomodoro,250);
  }
  renderPomodoro();
}

function resetPomodoro(){
  pomodoroRunning=false;
  pomodoroEndAt=null;
  pomodoroRemainingSec=pomodoroDurationSec;
  stopPomodoroInterval();
  renderPomodoro();
}

// v3.20 classroom tool: marquee
let marqueeRunning=false;
function marqueeDuration(){const speed=document.getElementById("marqueeSpeed")?.value||"normal";return speed==="slow"?16:speed==="fast"?7:11;}
function renderMarquee(){const input=document.getElementById("marqueeInput"),textEl=document.getElementById("marqueeText"),track=document.getElementById("marqueeTrack"),status=document.getElementById("marqueeStatus");if(!input||!textEl||!track)return;const text=String(input.value||"").trim();textEl.textContent=text||"請輸入跑馬燈文字";track.style.setProperty("--marquee-duration",`${marqueeDuration()}s`);track.classList.toggle("running",marqueeRunning&&!!text);if(status)status.textContent=marqueeRunning&&text?"播放中":"準備顯示";}
function startMarquee(){if(!String(document.getElementById("marqueeInput")?.value||"").trim()){toast("請先輸入跑馬燈文字");return;}marqueeRunning=true;renderMarquee();}
function stopMarquee(){marqueeRunning=false;renderMarquee();}


// v3.33 classroom tool: microphone noise monitor + quiet challenge
let noiseMode="normal", noiseStream=null, noiseAudioContext=null, noiseAnalyser=null, noiseFrame=0;
let noiseActive=false, noiseOverSince=0, noiseLastAlert=0, noiseLevel=0;
let challengeElapsedMs=0, challengeLastTick=0, challengeComplete=false;
function noiseEl(id){return document.getElementById(id)}
let noiseBalls=[], noiseBallCtx=null, noiseBallW=0, noiseBallH=0, noiseBallEnergy=0;
let noiseFloor=.006,noiseSmoothedRms=0,noiseIndicator=0,noiseCalibrating=false,noiseCalibrationUntil=0,noiseCalibrationSamples=[];
let noiseStandard="normal";
const NOISE_STANDARDS={quiet:55,normal:70,group:85};
function initNoiseBallPool(){
  const canvas=noiseEl("noiseBallCanvas"); if(!canvas)return;
  const rect=canvas.getBoundingClientRect(),dpr=Math.min(window.devicePixelRatio||1,2);
  const w=Math.max(280,Math.round(rect.width||620)),h=Math.max(180,Math.round(rect.height||260));
  const sizeChanged=canvas.width!==Math.round(w*dpr)||canvas.height!==Math.round(h*dpr);
  if(sizeChanged){
    canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);canvas.style.width=w+"px";canvas.style.height=h+"px";
    noiseBallCtx=canvas.getContext("2d");noiseBallCtx.setTransform(dpr,0,0,dpr,0,0);noiseBallW=w;noiseBallH=h;
  }
  const desired=w<430?30:48;
  if(!noiseBalls.length || noiseBalls.length!==desired){
    noiseBalls=[];
    for(let i=0;i<desired;i++){
      const r=8+Math.random()*12;
      noiseBalls.push({
        x:r+Math.random()*(w-r*2),
        y:Math.max(r,h-r-Math.random()*Math.min(h*.48,150)),
        vx:(Math.random()-.5)*.55,vy:Math.random()*.15,
        r,phase:Math.random()*Math.PI*2,hue:195+Math.random()*45
      });
    }
  }else if(sizeChanged){
    for(const b of noiseBalls){b.x=Math.max(b.r,Math.min(w-b.r,b.x));b.y=Math.max(b.r,Math.min(h-b.r,b.y))}
  }
}
function drawNoiseBallPool(now,level,warning){
  initNoiseBallPool();const ctx=noiseBallCtx;if(!ctx)return;
  // 聲音轉為「向上彈力」；安靜時則由重力把球帶回池底。
  const normalized=level/100;
  const threshold=Math.max(5,noiseSettings().threshold);
  const proximity=Math.max(0,Math.min(1,level/threshold));
  // 越接近警戒閾值，額外擾動會非線性升高；達到警戒值時最明顯。
  const proximityBoost=Math.pow(proximity,2.25);
  const target=Math.pow(normalized,1.12)*1.05 + proximityBoost*1.35;
  noiseBallEnergy+=(target-noiseBallEnergy)*(target>noiseBallEnergy?.16:.055);
  ctx.clearRect(0,0,noiseBallW,noiseBallH);
  const gravity=.075, lift=noiseBallEnergy*(.085+proximityBoost*.055);
  for(const b of noiseBalls){
    // 每顆球的相位略不同，避免整池同步上下移動。
    const pulse=.55+.45*Math.sin(now/155+b.phase);
    b.vy+=gravity-lift*(.55+pulse*.75);
    b.vx+=Math.sin(now/210+b.phase)*noiseBallEnergy*(.010+proximityBoost*.024);
    const maxX=.65+noiseBallEnergy*(2.0+proximityBoost*2.1),maxY=1.7+noiseBallEnergy*(4.8+proximityBoost*3.8);
    b.vx=Math.max(-maxX,Math.min(maxX,b.vx));
    b.vy=Math.max(-maxY,Math.min(maxY,b.vy));
    b.vx*=.996;b.vy*=.999;
    b.x+=b.vx;b.y+=b.vy;
    if(b.x<b.r){b.x=b.r;b.vx=Math.abs(b.vx)*.84}
    if(b.x>noiseBallW-b.r){b.x=noiseBallW-b.r;b.vx=-Math.abs(b.vx)*.84}
    if(b.y<b.r){b.y=b.r;b.vy=Math.abs(b.vy)*.78}
    if(b.y>noiseBallH-b.r){b.y=noiseBallH-b.r;b.vy=-Math.abs(b.vy)*(.45+noiseBallEnergy*.12)}
  }
  // 簡化彈性碰撞，讓安靜時能堆疊、吵雜時彼此彈開。
  for(let a=0;a<noiseBalls.length;a++)for(let b=a+1;b<noiseBalls.length;b++){
    const A=noiseBalls[a],B=noiseBalls[b],dx=B.x-A.x,dy=B.y-A.y,dist=Math.hypot(dx,dy)||.01,min=A.r+B.r;
    if(dist<min){
      const nx=dx/dist,ny=dy/dist,push=(min-dist)/2;
      A.x-=nx*push;A.y-=ny*push;B.x+=nx*push;B.y+=ny*push;
      const rel=(B.vx-A.vx)*nx+(B.vy-A.vy)*ny;
      if(rel<0){const bounce=.72;A.vx+=rel*nx*bounce;A.vy+=rel*ny*bounce;B.vx-=rel*nx*bounce;B.vy-=rel*ny*bounce}
    }
  }
  for(const b of noiseBalls){
    const grad=ctx.createRadialGradient(b.x-b.r*.32,b.y-b.r*.38,b.r*.12,b.x,b.y,b.r);
    grad.addColorStop(0,warning?"rgba(255,218,198,.98)":`hsla(${b.hue},95%,76%,.98)`);
    grad.addColorStop(.45,warning?"rgba(242,103,75,.96)":`hsla(${b.hue},88%,58%,.96)`);
    grad.addColorStop(1,warning?"rgba(196,48,42,.98)":`hsla(${b.hue},90%,42%,.98)`);
    ctx.beginPath();ctx.arc(b.x,b.y,b.r,0,Math.PI*2);ctx.fillStyle=grad;ctx.fill();
    ctx.beginPath();ctx.arc(b.x-b.r*.3,b.y-b.r*.34,b.r*.2,0,Math.PI*2);ctx.fillStyle="rgba(255,255,255,.52)";ctx.fill()
  }
  const pool=noiseEl("noiseBallPool");pool?.classList.toggle("warning",warning);
  if(pool)pool.style.transform=warning?`translate(${Math.sin(now/28)*3}px,${Math.cos(now/34)*3}px)`:"";
}

function noiseSettings(){return {sensitivity:Number(noiseEl("noiseSensitivity")?.value||100),threshold:Number(noiseEl("noiseThreshold")?.value||70),hold:Number(noiseEl("noiseHold")?.value||2)*1000,cooldown:Number(noiseEl("noiseCooldown")?.value||10)*1000,alertMode:noiseEl("noiseAlertMode")?.value||"both",target:Number(noiseEl("challengeTarget")?.value||300)*1000}}
function renderNoiseTool(){
  if(currentPage!=="scores" || currentScoreMode!=="noise") return;
  noiseEl("challengeBox")?.classList.toggle("hidden",noiseMode!=="challenge"); noiseEl("challengeTargetSetting")?.classList.toggle("hidden",noiseMode!=="challenge");
  document.querySelectorAll(".noise-mode-btn").forEach(b=>b.classList.toggle("active",b.dataset.noiseMode===noiseMode));
  const s=noiseSettings();
  if(noiseEl("sensitivityValue")) noiseEl("sensitivityValue").textContent=`${s.sensitivity}%`;
  document.querySelectorAll("[data-noise-standard]").forEach(b=>b.classList.toggle("active",b.dataset.noiseStandard===noiseStandard));
  if(noiseEl("thresholdValue"))noiseEl("thresholdValue").textContent=s.threshold; if(noiseEl("noiseThresholdMark"))noiseEl("noiseThresholdMark").style.left=`${s.threshold}%`;
  if(noiseEl("challengeTargetLabel"))noiseEl("challengeTargetLabel").textContent=formatNoiseTime(s.target); renderChallengeTime(); requestAnimationFrame(t=>drawNoiseBallPool(t,noiseActive?noiseLevel:0,false));
}
function formatNoiseTime(ms){const sec=Math.floor(ms/1000),m=Math.floor(sec/60),s=sec%60;return `${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`}
function renderChallengeTime(){if(noiseEl("challengeElapsed"))noiseEl("challengeElapsed").textContent=formatNoiseTime(challengeElapsedMs)}
function setNoiseMode(mode){noiseMode=mode; resetChallenge(); renderNoiseTool()}
function resetChallenge(){challengeElapsedMs=0;challengeLastTick=performance.now();challengeComplete=false;renderChallengeTime();if(noiseEl("challengeState"))noiseEl("challengeState").textContent=noiseActive?"挑戰進行中":"等待開始偵測"}
function setNoiseStandard(mode){
  noiseStandard=mode;
  if(mode!=="custom"&&NOISE_STANDARDS[mode]){
    const slider=noiseEl("noiseThreshold");if(slider)slider.value=NOISE_STANDARDS[mode];
  }
  renderNoiseTool();
}
function startNoiseCalibration(){
  if(!noiseActive){toast("請先開始音量偵測，再進行環境校正");return}
  noiseCalibrating=true;noiseCalibrationSamples=[];noiseCalibrationUntil=performance.now()+3000;
  if(noiseEl("calibrationStatus"))noiseEl("calibrationStatus").textContent="校正中…請保持環境安靜";
}
async function startNoiseMonitor(){
  if(noiseActive)return;
  if(!navigator.mediaDevices?.getUserMedia){toast("此瀏覽器不支援麥克風音量偵測");return}
  try{
    noiseStream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}});
    noiseAudioContext=new (window.AudioContext||window.webkitAudioContext)(); await noiseAudioContext.resume();
    const source=noiseAudioContext.createMediaStreamSource(noiseStream); noiseAnalyser=noiseAudioContext.createAnalyser(); noiseAnalyser.fftSize=1024; noiseAnalyser.smoothingTimeConstant=.72; source.connect(noiseAnalyser);
    noiseActive=true;noiseOverSince=0;challengeLastTick=performance.now();noiseLastVisualFrame=0;
    noiseSmoothedRms=0;noiseIndicator=0;noiseCalibrating=true;noiseCalibrationSamples=[];noiseCalibrationUntil=performance.now()+3000;
    if(noiseEl("calibrationStatus"))noiseEl("calibrationStatus").textContent="校正中…請保持環境安靜";noiseEl("noiseStartBtn").disabled=true;noiseEl("noiseStopBtn").disabled=false;if(noiseEl("noiseStatus"))noiseEl("noiseStatus").textContent="偵測中";noiseLoop();
  }catch(err){console.warn("Microphone unavailable",err);toast("無法使用麥克風，請確認瀏覽器權限");if(noiseEl("noiseStatus"))noiseEl("noiseStatus").textContent="麥克風未授權"}
}
function stopNoiseMonitor(){
  const hadRuntime=!!(noiseActive||noiseFrame||noiseStream||noiseAudioContext);
  if(noiseFrame)cancelAnimationFrame(noiseFrame);
  noiseFrame=0;noiseLastVisualFrame=0;noiseActive=false;
  noiseStream?.getTracks().forEach(t=>t.stop());noiseStream=null;
  if(noiseAudioContext&&noiseAudioContext.state!=="closed")noiseAudioContext.close().catch(()=>{});
  noiseAudioContext=null;noiseAnalyser=null;
  noiseLevel=0;noiseIndicator=0;noiseSmoothedRms=0;noiseCalibrating=false;noiseBallEnergy=0;
  const start=noiseEl("noiseStartBtn"),stop=noiseEl("noiseStopBtn");
  if(start)start.disabled=false;if(stop)stop.disabled=true;
  if(noiseEl("noiseStatus"))noiseEl("noiseStatus").textContent="已停止";
  if(noiseEl("noiseMessage"))noiseEl("noiseMessage").textContent="偵測已停止";
  if(noiseEl("noiseMeterFill"))noiseEl("noiseMeterFill").style.width="0%";
  if(noiseEl("noiseLevelText"))noiseEl("noiseLevelText").textContent="0";
  if(noiseEl("noiseStateBadge")){noiseEl("noiseStateBadge").textContent="等待偵測";noiseEl("noiseStateBadge").className="noise-state-badge"}
  // 只有音量工具仍在畫面上時才補畫靜止球池；離頁時不再做額外 canvas 工作。
  if(hadRuntime&&currentPage==="scores"&&currentScoreMode==="noise"&&noiseEl("noiseCanvas"))drawNoiseBallPool(performance.now(),0,false);
}
let noiseLastVisualFrame=0;
function noiseLoop(now=performance.now()){
  if(!noiseActive||!noiseAnalyser)return;
  const arr=new Uint8Array(noiseAnalyser.fftSize);noiseAnalyser.getByteTimeDomainData(arr);
  let sum=0;for(const v of arr){const x=(v-128)/128;sum+=x*x}const rms=Math.sqrt(sum/arr.length);

  if(noiseCalibrating){
    noiseCalibrationSamples.push(rms);
    if(now>=noiseCalibrationUntil){
      const sorted=[...noiseCalibrationSamples].sort((a,b)=>a-b);
      // 使用中位數降低校正期間偶發聲響的影響。
      noiseFloor=Math.max(.0015,sorted[Math.floor(sorted.length*.5)]||rms||.006);
      noiseCalibrating=false;noiseSmoothedRms=noiseFloor;noiseIndicator=0;
      if(noiseEl("calibrationStatus"))noiseEl("calibrationStatus").textContent="已完成";
    }
    noiseLevel=0;
    if(now-noiseLastVisualFrame>=33){noiseLastVisualFrame=now;updateNoiseVisual(now)}
    noiseFrame=requestAnimationFrame(noiseLoop);return;
  }

  // 第一層：裝置微調；第二層：相對背景噪音；第三層：快升慢降平滑，抑制咳嗽、關門等瞬間尖峰。
  const trim=noiseSettings().sensitivity/100;
  const relative=Math.max(0,(rms-noiseFloor)*trim);
  const attack=relative>noiseSmoothedRms?.18:.045;
  noiseSmoothedRms+=(relative-noiseSmoothedRms)*attack;
  const ratio=noiseSmoothedRms/Math.max(.0025,noiseFloor);
  const targetIndicator=Math.max(0,Math.min(100,Math.pow(Math.min(1,ratio/7.5),.62)*100));
  const indicatorAttack=targetIndicator>noiseIndicator?.16:.055;
  noiseIndicator+=(targetIndicator-noiseIndicator)*indicatorAttack;
  noiseLevel=Math.round(noiseIndicator);
  if(now-noiseLastVisualFrame>=33){noiseLastVisualFrame=now;updateNoiseVisual(now)}
  noiseFrame=requestAnimationFrame(noiseLoop)
}
function updateNoiseVisual(now){
  const s=noiseSettings(),over=noiseLevel>=s.threshold,fill=noiseEl("noiseMeterFill");if(fill)fill.style.width=`${noiseLevel}%`;if(noiseEl("noiseLevelText"))noiseEl("noiseLevelText").textContent=`${noiseLevel}`;
  drawNoiseBallPool(now,noiseLevel,over);
  const ratioToLimit=noiseLevel/Math.max(1,s.threshold);
  let state="安靜",stateClass="quiet";
  if(ratioToLimit>=1){state="超過警戒",stateClass="over"}
  else if(ratioToLimit>=.85){state="接近警戒",stateClass="near"}
  else if(ratioToLimit>=.62){state="偏吵",stateClass="busy"}
  else if(ratioToLimit>=.35){state="正常",stateClass="normal"}
  if(noiseEl("noiseStateBadge")){noiseEl("noiseStateBadge").textContent=noiseCalibrating?"環境校正中":state;noiseEl("noiseStateBadge").className=`noise-state-badge ${noiseCalibrating?"calibrating":stateClass}`}
  if(noiseCalibrating){noiseOverSince=0;if(noiseEl("noiseMessage"))noiseEl("noiseMessage").textContent="請保持環境安靜，正在建立背景基準…"}
  else if(over){if(!noiseOverSince)noiseOverSince=now;const held=now-noiseOverSince>=s.hold;if(noiseEl("noiseMessage"))noiseEl("noiseMessage").textContent=held?"🔔 音量超過警戒標準":"接近警戒…";if(held&&now-noiseLastAlert>=s.cooldown){noiseLastAlert=now;triggerNoiseAlert(s.alertMode)}}
  else{noiseOverSince=0;if(noiseEl("noiseMessage"))noiseEl("noiseMessage").textContent=state}
  if(noiseMode==="challenge"&&!challengeComplete){const dt=Math.max(0,now-challengeLastTick);const paused=over&&noiseOverSince&&now-noiseOverSince>=s.hold;if(!paused)challengeElapsedMs+=dt;challengeLastTick=now;if(noiseEl("challengeState"))noiseEl("challengeState").textContent=paused?"⏸ 音量超標，計時暫停":"挑戰進行中";if(challengeElapsedMs>=s.target){challengeElapsedMs=s.target;challengeComplete=true;if(noiseEl("challengeState"))noiseEl("challengeState").textContent="🎉 挑戰成功！";noiseEl("noiseVisual")?.classList.add("challenge-success");setTimeout(()=>noiseEl("noiseVisual")?.classList.remove("challenge-success"),1800);triggerNoiseAlert("both",true)}renderChallengeTime()}else challengeLastTick=now;
}
function triggerNoiseAlert(mode,success=false){noiseEl("noiseVisual")?.classList.add(success?"success-flash":"alert-flash");setTimeout(()=>noiseEl("noiseVisual")?.classList.remove("alert-flash","success-flash"),700);if(mode==="both")playNoiseTone(success)}
function playNoiseTone(success=false){try{const ctx=noiseAudioContext;if(!ctx)return;const osc=ctx.createOscillator(),gain=ctx.createGain();osc.frequency.value=success?740:520;gain.gain.setValueAtTime(.0001,ctx.currentTime);gain.gain.exponentialRampToValueAtTime(.12,ctx.currentTime+.02);gain.gain.exponentialRampToValueAtTime(.0001,ctx.currentTime+.22);osc.connect(gain);gain.connect(ctx.destination);osc.start();osc.stop(ctx.currentTime+.24)}catch(e){}}

function studentScore(studentId){
  const value = Number(data.scores?.[studentId] ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function changeStudentScore(studentId, delta){
  if(!data.scores || typeof data.scores!=="object") data.scores = {};
  data.scores[studentId] = studentScore(studentId) + delta;
  saveData();
}

function openScoreAdjust(kind,id){
  const isGroup=kind==="group",label=isGroup?(data.groups.find(g=>g.id===id)?.name||"小組"):(data.students.find(s=>s.id===id)?.name||"學生");
  let scoreAdjustMode="plus";
  showModal(`調整${isGroup?"小組":"個人"}積分`,`<form id="scoreAdjustForm" class="modal-form">
    <div class="notice-box">${escapeHtml(label)}｜先選擇加分或減分，再輸入分數。</div>
    <div class="score-adjust-mode" role="group" aria-label="積分調整方式">
      <button type="button" class="score-adjust-mode-btn active" data-score-adjust-mode="plus">＋ 加分</button>
      <button type="button" class="score-adjust-mode-btn" data-score-adjust-mode="minus">－ 減分</button>
    </div>
    <label><span>分數</span><input id="scoreAdjustValue" type="number" min="1" step="1" value="2" inputmode="numeric" required></label>
    <div class="modal-actions"><button type="button" class="secondary" onclick="closeModal()">取消</button><button class="primary">套用</button></div>
  </form>`);
  document.querySelectorAll("[data-score-adjust-mode]").forEach(btn=>btn.addEventListener("click",()=>{
    scoreAdjustMode=btn.dataset.scoreAdjustMode==="minus"?"minus":"plus";
    document.querySelectorAll("[data-score-adjust-mode]").forEach(x=>x.classList.toggle("active",x===btn));
  }));
  document.getElementById("scoreAdjustForm").addEventListener("submit",e=>{
    e.preventDefault();
    const value=Number(document.getElementById("scoreAdjustValue").value);
    if(!Number.isFinite(value)||value<=0){toast("請輸入大於 0 的分數");return}
    const delta=scoreAdjustMode==="minus"?-value:value;
    isGroup?changeGroupScore(id,delta):changeStudentScore(id,delta);
    closeModal();
  });
}
function renderScores(){
  const list = document.getElementById("scoreList");
  if(!list) return;
  const students = [...data.students].sort((a,b)=>a.number-b.number);
  if(!students.length){
    list.innerHTML = `<div class="empty">尚未建立學生名單，請先從班級首頁的「班級資料管理」加入學生。</div>`;
    return;
  }
  list.innerHTML = students.map(s=>{
    const score = studentScore(s.id);
    return `
      <div class="score-card">
        <div class="score-student">
          <div class="student-no">${String(s.number).padStart(2,"0")}</div>
          <div class="item-title">${escapeHtml(s.name)}</div>
        </div>
        <div class="score-controls">
          <button class="score-btn minus" onclick="changeStudentScore('${s.id}',-1)">−</button>
          <div class="score-value ${score<0 ? "negative" : score>0 ? "positive" : ""}">${score}</div>
          <button class="score-btn plus" onclick="changeStudentScore('${s.id}',1)">＋</button><button class="score-btn score-more" onclick="openScoreAdjust('student','${s.id}')">±</button>
        </div>
      </div>
    `;
  }).join("");
}

function groupScore(groupId){
  const value = Number(data.groupScores?.[groupId] ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function changeGroupScore(groupId, delta){
  if(!data.groupScores || typeof data.groupScores!=="object") data.groupScores = {};
  data.groupScores[groupId] = groupScore(groupId) + delta;
  saveData();
}


function openTransferGroupScores(){
  normalizeGroups();
  const groups=data.groups.filter(g=>g.studentIds.length);
  if(!groups.length){
    toast("目前沒有可歸分的小組");
    return;
  }

  const rows=groups.map((g,i)=>{
    const members=g.studentIds.map(id=>data.students.find(s=>s.id===id)).filter(Boolean);
    const score=groupScore(g.id);
    return `
      <div class="transfer-group-row">
        <div>
          <strong>${escapeHtml(g.name || `第 ${i+1} 組`)}</strong>
          <div class="item-sub">${members.length} 人</div>
        </div>
        <div class="transfer-score ${score<0 ? "negative" : score>0 ? "positive" : ""}">${score>0?"+":""}${score}</div>
      </div>`;
  }).join("");

  showModal("小組積分歸分",`
    <div class="modal-form">
      <div class="notice-box">
        按下「確認歸分」後，每位學生會依目前所屬小組取得該組的全部積分。<br>
        例如第 1 組目前為 +3 分，該組每位學生的個人積分都會增加 3 分；負分也會一併計入。
      </div>
      <div class="transfer-group-list">${rows}</div>
      <label class="transfer-reset-option">
        <input id="resetGroupsAfterTransfer" type="checkbox" checked>
        <span>歸分完成後，將所有小組積分歸零</span>
      </label>
      <div class="modal-actions">
        <button type="button" class="secondary" onclick="closeModal()">取消</button>
        <button type="button" class="primary" onclick="confirmTransferGroupScores()">確認歸分</button>
      </div>
    </div>
  `);
}

function confirmTransferGroupScores(){
  normalizeGroups();
  if(!data.scores || typeof data.scores!=="object") data.scores={};

  let affected=0;
  data.groups.forEach(g=>{
    const score=groupScore(g.id);
    if(score===0) return;
    g.studentIds.forEach(studentId=>{
      if(!data.students.some(s=>s.id===studentId)) return;
      data.scores[studentId]=studentScore(studentId)+score;
      affected++;
    });
  });

  if(!affected){
    toast("目前沒有可歸分的小組積分");
    return;
  }

  const shouldReset=document.getElementById("resetGroupsAfterTransfer")?.checked ?? true;
  if(shouldReset){
    if(!data.groupScores || typeof data.groupScores!=="object") data.groupScores={};
    data.groups.forEach(g=>{ data.groupScores[g.id]=0; });
  }

  saveData();
  closeModal();
  toast(`已將小組積分歸分給 ${affected} 位學生`);
}

function normalizeGroups(){
  if(!Array.isArray(data.groups)) data.groups=[];
  const studentIds = new Set(data.students.map(s=>s.id));
  data.groups = data.groups.map((g,i)=>({
    id:g.id || uid("g"),
    name:g.name || `第 ${i+1} 組`,
    studentIds:Array.isArray(g.studentIds) ? g.studentIds.filter(id=>studentIds.has(id)) : []
  }));
}

function renderGroupScores(){
  const list = document.getElementById("groupScoreList");
  if(!list) return;
  normalizeGroups();

  if(!data.groups.length){
    list.innerHTML = `<div class="empty">尚未建立小組。可使用「手動分組」或「隨機分組」開始。</div>`;
    return;
  }

  list.innerHTML = data.groups.map((g,index)=>{
    const score=groupScore(g.id);
    const members=g.studentIds
      .map(id=>data.students.find(s=>s.id===id))
      .filter(Boolean)
      .sort((a,b)=>a.number-b.number);

    return `
      <div class="group-score-card">
        <div class="group-card-head">
          <div>
            <div class="group-name">${escapeHtml(g.name || `第 ${index+1} 組`)}</div>
            <div class="item-sub">${members.length} 人</div>
          </div>
          <div class="group-card-actions">
            <button class="secondary small-btn" onclick="editGroup('${g.id}')">編輯</button>
            <button class="ghost-danger small-btn" onclick="deleteGroup('${g.id}')">刪除</button>
          </div>
        </div>

        <div class="group-members">
          ${members.length ? members.map(s=>`<span class="group-member-chip">${String(s.number).padStart(2,"0")} ${escapeHtml(s.name)}</span>`).join("") : `<span class="muted">尚無成員</span>`}
        </div>

        <div class="score-controls group-score-controls">
          <button class="score-btn minus" onclick="changeGroupScore('${g.id}',-1)">−</button>
          <div class="score-value ${score<0 ? "negative" : score>0 ? "positive" : ""}">${score}</div>
          <button class="score-btn plus" onclick="changeGroupScore('${g.id}',1)">＋</button><button class="score-btn score-more" onclick="openScoreAdjust('group','${g.id}')">±</button>
        </div>
      </div>
    `;
  }).join("");
}

function openManualGrouping(){
  if(!data.students.length){
    toast("請先建立學生名單");
    return;
  }
  normalizeGroups();
  if(!data.groups.length){
    data.groups=[{id:uid("g"),name:"第 1 組",studentIds:[]}];
  }

  const groupOptions = data.groups.map((g,i)=>`<option value="${g.id}">${escapeHtml(g.name || `第 ${i+1} 組`)}</option>`).join("");
  const rows=[...data.students].sort((a,b)=>a.number-b.number).map(s=>{
    const current=data.groups.find(g=>g.studentIds.includes(s.id))?.id || "";
    return `
      <div class="manual-group-row">
        <div class="manual-student">${String(s.number).padStart(2,"0")} ${escapeHtml(s.name)}</div>
        <select data-manual-student="${s.id}">
          <option value="">未分組</option>
          ${groupOptions.replace(`value="${current}"`,`value="${current}" selected`)}
        </select>
      </div>`;
  }).join("");

  showModal("手動分組",`
    <div class="modal-form">
      <div class="manual-group-top">
        <label><span>小組數量</span><input id="manualGroupCount" type="number" min="1" max="20" value="${data.groups.length}"></label>
        <button type="button" class="secondary" onclick="rebuildManualGroupSelectors()">套用組數</button>
      </div>
      <div id="manualGroupRows" class="manual-group-list">${rows}</div>
      <div class="modal-actions">
        <button type="button" class="secondary" onclick="closeModal()">取消</button>
        <button type="button" class="primary" onclick="saveManualGrouping()">儲存分組</button>
      </div>
    </div>
  `);
}

function rebuildManualGroupSelectors(){
  const count=Math.max(1,Math.min(20,Number(document.getElementById("manualGroupCount")?.value)||1));
  const oldGroups=[...data.groups];
  const next=[];
  for(let i=0;i<count;i++){
    next.push(oldGroups[i] || {id:uid("g"),name:`第 ${i+1} 組`,studentIds:[]});
  }
  data.groups=next;
  openManualGrouping();
}

function saveManualGrouping(){
  normalizeGroups();
  data.groups.forEach(g=>g.studentIds=[]);
  document.querySelectorAll("[data-manual-student]").forEach(sel=>{
    const group=data.groups.find(g=>g.id===sel.value);
    if(group) group.studentIds.push(sel.dataset.manualStudent);
  });
  persistActiveClass();
  closeModal();
  renderGroupScores();
  toast("小組分組已儲存");
}

function openRandomGrouping(){
  if(!data.students.length){
    toast("請先建立學生名單");
    return;
  }
  showModal("隨機分組",`
    <form id="randomGroupingForm" class="modal-form">
      <label>
        <span>要分成幾組？</span>
        <input id="randomGroupCount" type="number" min="1" max="${Math.max(1,data.students.length)}" value="${Math.min(4,Math.max(1,data.students.length))}" required>
      </label>
      <div class="item-sub">學生會隨機平均分配到各組；會取代目前的小組成員配置。</div>
      <div class="modal-actions">
        <button type="button" class="secondary" onclick="closeModal()">取消</button>
        <button class="primary" type="submit">開始分組</button>
      </div>
    </form>
  `);
  document.getElementById("randomGroupingForm").addEventListener("submit",e=>{
    e.preventDefault();
    const count=Math.max(1,Math.min(data.students.length,Number(document.getElementById("randomGroupCount").value)||1));
    randomizeGroups(count);
  });
}

function randomizeGroups(count){
  const shuffled=[...data.students].sort(()=>Math.random()-.5);
  const oldScores=data.groupScores || {};
  const groups=Array.from({length:count},(_,i)=>({
    id:data.groups?.[i]?.id || uid("g"),
    name:data.groups?.[i]?.name || `第 ${i+1} 組`,
    studentIds:[]
  }));
  shuffled.forEach((s,i)=>groups[i%count].studentIds.push(s.id));
  data.groups=groups;
  data.groupScores=Object.fromEntries(groups.map(g=>[g.id,Number(oldScores[g.id]||0)]));
  saveData();
  closeModal();
  setScoreMode("group");
  toast(`已隨機分成 ${count} 組`);
}

function editGroup(groupId){
  const group=data.groups.find(g=>g.id===groupId);
  if(!group) return;

  const memberIds=new Set(group.studentIds || []);
  const studentOptions=[...data.students]
    .sort((a,b)=>a.number-b.number)
    .map(s=>`
      <label class="group-edit-student">
        <input type="checkbox" value="${s.id}" ${memberIds.has(s.id) ? "checked" : ""}>
        <span>${String(s.number).padStart(2,"0")} ${escapeHtml(s.name)}</span>
      </label>
    `).join("");

  showModal("編輯小組",`
    <form id="editGroupForm" class="modal-form">
      <label>
        <span>小組名稱</span>
        <input id="editGroupName" value="${escapeAttr(group.name || "")}" required>
      </label>
      <div>
        <span class="form-label">小組成員</span>
        <div id="editGroupMembers" class="group-edit-students">${studentOptions}</div>
      </div>
      <div class="modal-actions">
        <button type="button" class="secondary" onclick="closeModal()">取消</button>
        <button class="primary" type="submit">儲存變更</button>
      </div>
    </form>
  `);

  document.getElementById("editGroupForm").addEventListener("submit",e=>{
    e.preventDefault();
    group.name=document.getElementById("editGroupName").value.trim();
    group.studentIds=[...document.querySelectorAll("#editGroupMembers input:checked")].map(el=>el.value);

    const selected=new Set(group.studentIds);
    data.groups.forEach(g=>{
      if(g.id===group.id) return;
      g.studentIds=(g.studentIds || []).filter(id=>!selected.has(id));
    });

    saveData();
    closeModal();
    setScoreMode("group");
    toast("小組資料已更新");
  });
}

function deleteGroup(groupId){
  const group=data.groups.find(g=>g.id===groupId);
  if(!group) return;
  const score=groupScore(groupId);
  const message=score!==0
    ? `確定要刪除「${group.name}」嗎？\n\n此小組目前有 ${score} 分，刪除後小組成員配置與小組積分都會移除。學生與個人積分不受影響。`
    : `確定要刪除「${group.name}」嗎？\n\n小組成員配置會移除，但學生與個人積分不受影響。`;
  if(!confirm(message)) return;

  data.groups=data.groups.filter(g=>g.id!==groupId);
  if(data.groupScores && typeof data.groupScores==="object"){
    delete data.groupScores[groupId];
  }
  saveData();
  setScoreMode("group");
  toast("小組已刪除");
}

function resetGroupScores(){
  if(!data.groups.length){
    toast("目前沒有小組");
    return;
  }
  if(!confirm("確定要將所有小組積分歸零嗎？")) return;
  data.groupScores={};
  saveData();
  toast("小組積分已歸零");
}




function addStudentTag(studentId){
  const s=data.students.find(x=>x.id===studentId),input=document.getElementById(`seatStudentTagInput-${studentId}`);if(!s||!input)return;
  const tag=input.value.trim();if(!tag)return;if(!Array.isArray(s.tags))s.tags=[];if(!s.tags.includes(tag))s.tags.push(tag);saveData();openSeatTagSettings();
}
function removeStudentTag(studentId,encoded){
  const s=data.students.find(x=>x.id===studentId);if(!s)return;const tag=decodeURIComponent(encoded);
  s.tags=(s.tags||[]).filter(t=>t!==tag);saveData();openSeatTagSettings();
}
function seatingStudentOptions(selected=[]){
  return [...data.students].sort((a,b)=>a.number-b.number).map(s=>`<label class="rule-student"><input type="checkbox" value="${s.id}" ${selected.includes(s.id)?"checked":""}> ${String(s.number).padStart(2,"0")} ${escapeHtml(s.name)}</label>`).join("");
}
function allStudentTags(){return [...new Set(data.students.flatMap(s=>s.tags||[]))].sort((a,b)=>a.localeCompare(b,"zh-Hant"))}
function openSeatSettings(){
  normalizeSeating();
  showModal("設定",`<div class="seat-backstage">
    <div><strong>教師後台</strong><p class="muted">以下設定不會出現在座位展示模式中。</p></div>
    <button type="button" class="seat-setting-entry" onclick="openSeatTagSettings()"><span><b>學生註記</b><small>建立與管理座位分配使用的學生分類</small></span><span>›</span></button>
    <button type="button" class="seat-setting-entry" onclick="openSeatRules()"><span><b>隱藏分配規則</b><small>設定學生群組、註記與座位限制</small></span><span>›</span></button>
    <div class="seat-setting-note">「隨機分配」會自動套用所有已啟用的隱藏規則。</div>
  </div>`);
}
function openSeatTagSettings(){
  const students=[...data.students].sort((a,b)=>a.number-b.number);
  showModal("學生註記",`
    <div class="seat-rule-actions"><button class="secondary" onclick="openSeatSettings()">← 返回設定</button></div>
    <p class="muted">註記僅供座位分配規則分類使用，可在建立規則時直接套用。</p>
    <div class="seat-tag-list">${students.length?students.map(s=>`
      <div class="seat-tag-card">
        <div class="seat-tag-student"><strong>${String(s.number).padStart(2,"0")} ${escapeHtml(s.name)}</strong>
          <div class="student-tags">${(s.tags||[]).map(t=>`<span>${escapeHtml(t)} <button type="button" aria-label="移除 ${escapeHtml(t)}" onclick="removeStudentTag('${s.id}','${encodeURIComponent(t)}')">×</button></span>`).join("")||"<em>尚無標籤</em>"}</div>
        </div>
        <div class="tag-add-row"><input id="seatStudentTagInput-${s.id}" placeholder="新增註記"><button type="button" class="secondary" onclick="addStudentTag('${s.id}')">新增</button></div>
      </div>`).join(""):`<div class="empty">尚未建立學生。</div>`}</div>`);
}
function seatRuleKindLabel(kind){
  return {around8:"周圍八格不相鄰",checkerboard:"梅花座",fixedSeat:"指定特定座位",front2:"指定坐前兩排",noCorner:"不能坐角落",back2:"指定坐後兩排",horizontalAdjacent:"左右相鄰"}[kind]||"規則";
}
function seatRuleTargetLabel(r){
  if(r.type==="tag")return `註記：${escapeHtml(r.tag||"")}`;
  const names=(r.studentIds||[]).map(id=>data.students.find(s=>s.id===id)?.name).filter(Boolean);
  return names.length?escapeHtml(names.join("、")):`${(r.studentIds||[]).length} 位學生`;
}
function seatRuleSeatOptions(selectedIndex=""){
  normalizeSeating();const {rows,cols,blocked}=data.seating;let html="";
  for(let i=0;i<rows*cols;i++){
    const row=Math.floor(i/cols)+1,col=i%cols+1,isBlocked=blocked[i]===true;
    html+=`<option value="${i}" ${String(i)===String(selectedIndex)?"selected":""} ${isBlocked?"disabled":""}>第 ${row} 排・第 ${col} 位${isBlocked?"（已封鎖）":""}</option>`;
  }
  return html;
}
function updateSeatRuleFormUI(){
  const type=document.getElementById("seatRuleType"),kind=document.getElementById("seatRuleKind");
  if(!type||!kind)return;
  const group=document.getElementById("seatRuleGroupBox"),tag=document.getElementById("seatRuleTagBox"),fixed=document.getElementById("seatRuleFixedBox"),hint=document.getElementById("seatRuleTargetHint");
  group.style.display=type.value==="group"?"block":"none";
  tag.style.display=type.value==="tag"?"block":"none";
  fixed.style.display=kind.value==="fixedSeat"?"block":"none";
  if(hint)hint.textContent=kind.value==="fixedSeat"?"指定特定座位需選擇 1 位學生。":kind.value==="horizontalAdjacent"?"左右相鄰至少選擇 2 位學生；多人時會安排在同一排連續座位。":kind.value==="checkerboard"?"梅花座中的學生彼此前後左右不可相鄰，但斜角可以相鄰。":"可選擇 1 位以上學生，或改用學生註記。";
  if(kind.value==="fixedSeat"&&type.value==="tag"){type.value="group";group.style.display="block";tag.style.display="none"}
}
function seatRuleKindOptions(selected=""){
  return [
    ["around8","周圍八格不相鄰"],
    ["checkerboard","梅花座"],
    ["fixedSeat","指定特定座位"],
    ["front2","指定坐前兩排"],
    ["noCorner","不能坐角落"],
    ["back2","指定坐後兩排"],
    ["horizontalAdjacent","左右相鄰"]
  ].map(([v,t])=>`<option value="${v}" ${selected===v?"selected":""}>${t}</option>`).join("");
}
function openSeatRules(){
  normalizeSeating();
  // v2.0.7：舊版「左右不相鄰／前後左右不相鄰」正式退場，不再參與分配。
  data.seating.rules=data.seating.rules.filter(r=>!["horizontal","orthogonal","front"].includes(r.kind));
  const rules=data.seating.rules;
  showModal("隱藏分配規則",`
    <p class="muted">規則只供教師分配座位使用，不會出現在展示模式或學生視角。</p>
    <div class="seat-rule-actions"><button class="secondary" onclick="openSeatSettings()">← 返回設定</button><button class="secondary" onclick="openNewSeatRule()">＋新增規則</button></div>
    <div class="seat-rule-list">${rules.length?rules.map(r=>`<div class="seat-rule-card"><div><strong>${escapeHtml(r.name||"未命名規則")}</strong><div class="item-sub">${seatRuleTargetLabel(r)}｜${seatRuleKindLabel(r.kind)}${r.kind==="fixedSeat"&&Number.isInteger(Number(r.seatIndex))?`（${Math.floor(Number(r.seatIndex)/data.seating.cols)+1}排${Number(r.seatIndex)%data.seating.cols+1}位）`:""}</div></div><label class="rule-toggle"><input type="checkbox" ${r.enabled!==false?"checked":""} onchange="toggleSeatRule('${r.id}',this.checked)">啟用</label><button class="secondary" onclick="editSeatRule('${r.id}')">編輯</button><button class="secondary" onclick="deleteSeatRule('${r.id}')">刪除</button></div>`).join(""):`<div class="empty">尚未建立分配規則。</div>`}</div>`);
}
function seatRuleFormMarkup(r=null){
  const tags=allStudentTags(),type=r?.type||"group";
  return `<form id="${r?"seatRuleEditForm":"seatRuleForm"}" class="modal-form">
    <label><span>規則名稱</span><input id="seatRuleName" value="${escapeHtml(r?.name||"")}" placeholder="例如：小明坐前兩排" required></label>
    <label><span>規則</span><select id="seatRuleKind">${seatRuleKindOptions(r?.kind||"around8")}</select></label>
    <label><span>套用方式</span><select id="seatRuleType"><option value="group" ${type==="group"?"selected":""}>指定學生</option><option value="tag" ${type==="tag"?"selected":""}>依學生註記</option></select></label>
    <div id="seatRuleGroupBox" style="${type==="tag"?"display:none":""}"><span class="setting-title">選擇學生</span><div id="seatRuleTargetHint" class="item-sub"></div><div class="rule-student-grid">${seatingStudentOptions(r?.studentIds||[])}</div></div>
    <label id="seatRuleTagBox" style="${type==="tag"?"":"display:none"}"><span>學生註記</span><select id="seatRuleTag">${tags.map(t=>`<option ${t===r?.tag?"selected":""}>${escapeHtml(t)}</option>`).join("")}</select></label>
    <label id="seatRuleFixedBox" style="${r?.kind==="fixedSeat"?"":"display:none"}"><span>指定座位</span><select id="seatRuleFixedSeat">${seatRuleSeatOptions(r?.seatIndex??"")}</select></label>
    <div class="modal-actions"><button type="button" class="secondary" onclick="openSeatRules()">取消</button><button class="primary">${r?"儲存修改":"建立規則"}</button></div>
  </form>`;
}
function readSeatRuleForm(){
  const type=document.getElementById("seatRuleType").value,kind=document.getElementById("seatRuleKind").value;
  const ids=[...document.querySelectorAll("#seatRuleGroupBox input:checked")].map(x=>x.value);
  const tag=document.getElementById("seatRuleTag")?.value||"";
  const seatIndex=kind==="fixedSeat"?Number(document.getElementById("seatRuleFixedSeat").value):null;
  if(type==="group"){
    const min=kind==="horizontalAdjacent"?2:1,max=kind==="fixedSeat"?1:Infinity;
    if(ids.length<min){toast(kind==="horizontalAdjacent"?"左右相鄰至少選擇 2 位學生":"請至少選擇 1 位學生");return null}
    if(ids.length>max){toast("指定特定座位一次只能選擇 1 位學生");return null}
  }
  if(type==="tag"&&!tag){toast("請先替學生建立註記");return null}
  if(kind==="fixedSeat"&&type!=="group"){toast("指定特定座位請直接選擇 1 位學生");return null}
  if(kind==="fixedSeat"&&data.seating.blocked[seatIndex]){toast("指定的座位目前已封鎖");return null}
  return {name:document.getElementById("seatRuleName").value.trim(),type,studentIds:ids,tag,kind,seatIndex};
}
function bindSeatRuleForm(formId,onSubmit){
  const type=document.getElementById("seatRuleType"),kind=document.getElementById("seatRuleKind");
  type.addEventListener("change",updateSeatRuleFormUI);kind.addEventListener("change",updateSeatRuleFormUI);updateSeatRuleFormUI();
  document.getElementById(formId).addEventListener("submit",e=>{e.preventDefault();const v=readSeatRuleForm();if(v)onSubmit(v)});
}
function openNewSeatRule(){
  showModal("新增分配規則",seatRuleFormMarkup());
  bindSeatRuleForm("seatRuleForm",v=>{data.seating.rules.push({id:uid("sr"),...v,enabled:true});saveData();openSeatRules()});
}
function editSeatRule(id){
  const r=data.seating.rules.find(x=>x.id===id);if(!r)return;
  showModal("編輯分配規則",seatRuleFormMarkup(r));
  bindSeatRuleForm("seatRuleEditForm",v=>{Object.assign(r,v);saveData();openSeatRules()});
}
function toggleSeatRule(id,enabled){const r=data.seating.rules.find(x=>x.id===id);if(r){r.enabled=enabled;saveData();openSeatRules()}}
function deleteSeatRule(id){if(!confirm("確定刪除這條分配規則嗎？"))return;data.seating.rules=data.seating.rules.filter(x=>x.id!==id);saveData();openSeatRules()}
function seatCoords(i,cols){return {r:Math.floor(i/cols),c:i%cols}}
function seatRuleIds(rule){
  return rule.type==="tag"?data.students.filter(s=>(s.tags||[]).includes(rule.tag)).map(s=>s.id):(rule.studentIds||[]);
}
function violatesSeatRules(slots){
  const cols=data.seating.cols,rows=data.seating.rows,position={};slots.forEach((id,i)=>{if(id)position[id]=i});
  for(const rule of data.seating.rules.filter(r=>r.enabled!==false)){
    const ids=seatRuleIds(rule).filter(id=>position[id]!=null);
    if(rule.kind==="around8"){
      for(let a=0;a<ids.length;a++)for(let b=a+1;b<ids.length;b++){const A=seatCoords(position[ids[a]],cols),B=seatCoords(position[ids[b]],cols);if(Math.max(Math.abs(A.r-B.r),Math.abs(A.c-B.c))===1)return true}
    }else if(rule.kind==="checkerboard"){
      for(let a=0;a<ids.length;a++)for(let b=a+1;b<ids.length;b++){const A=seatCoords(position[ids[a]],cols),B=seatCoords(position[ids[b]],cols);if(Math.abs(A.r-B.r)+Math.abs(A.c-B.c)===1)return true}
    }else if(rule.kind==="fixedSeat"){
      if(ids.length&&position[ids[0]]!==Number(rule.seatIndex))return true;
    }else if(rule.kind==="front2"){
      if(ids.some(id=>seatCoords(position[id],cols).r>Math.min(1,rows-1)))return true;
    }else if(rule.kind==="back2"){
      if(ids.some(id=>seatCoords(position[id],cols).r<Math.max(0,rows-2)))return true;
    }else if(rule.kind==="noCorner"){
      const corners=new Set([0,cols-1,(rows-1)*cols,rows*cols-1]);
      if(ids.some(id=>corners.has(position[id])))return true;
    }else if(rule.kind==="horizontalAdjacent"){
      if(ids.length>=2){
        const coords=ids.map(id=>seatCoords(position[id],cols)).sort((a,b)=>a.c-b.c);
        if(coords.some(x=>x.r!==coords[0].r))return true;
        for(let i=1;i<coords.length;i++)if(coords[i].c!==coords[i-1].c+1)return true;
      }
    }
  }
  return false;
}
function seatSoftScore(){return 0}

function createSeatHistorySnapshot(label="手動儲存"){
  normalizeSeating();if(!data.seating.slots.some(Boolean))return false;
  data.seating.history.unshift({id:uid("sh"),at:new Date().toISOString(),label,rows:data.seating.rows,cols:data.seating.cols,slots:[...data.seating.slots],blocked:[...data.seating.blocked],view:data.seating.view});
  data.seating.history=data.seating.history.slice(0,20);return true;
}
function saveSeatHistory(label="手動儲存"){
  if(!createSeatHistorySnapshot(label)){toast("目前沒有座位可以儲存");return}
  saveData();toast("已儲存座位快照");
}
function openSeatHistory(){
  normalizeSeating();showModal("座位歷史",`<p class="muted">每班保留最近 20 份座位紀錄。</p><div class="seat-history-list">${data.seating.history.length?data.seating.history.map(x=>`<div class="seat-history-card"><div><strong>${escapeHtml(x.label)}</strong><div class="item-sub">${new Date(x.at).toLocaleString("zh-TW")}｜${x.rows} × ${x.cols}｜${x.view==="student"?"學生視角":x.view==="teacher"?"教師視角":"舊版紀錄"}</div></div><button class="secondary" onclick="previewSeatHistory('${x.id}')">查看</button><button class="secondary" onclick="restoreSeatHistory('${x.id}')">恢復</button><button class="secondary" onclick="deleteSeatHistory('${x.id}')">刪除</button></div>`).join(""):`<div class="empty">目前沒有座位歷史。</div>`}</div>`);
}

function seatSnapshotHtml(x){
  const snapshotView=x.view==="student"?"student":x.view==="teacher"?"teacher":data.seating.view;
  const order=[...Array(x.rows*x.cols).keys()];
  if(snapshotView==="teacher")order.reverse();
  const grid=`<div class="seat-grid preview-grid" style="grid-template-columns:repeat(${x.cols},minmax(0,1fr))">${order.map(i=>{const s=data.students.find(v=>v.id===x.slots[i]),blocked=Array.isArray(x.blocked)&&x.blocked[i];return `<div class="seat-slot ${blocked?"blocked":s?"occupied":"empty"}">${blocked?`<span class="seat-blocked-label">已封鎖</span>`:s?`<div class="seat-number">${String(s.number).padStart(2,"0")}</div><strong>${escapeHtml(s.name)}</strong>`:"<span>空位</span>"}</div>`}).join("")}</div>`;
  const front=`<div class="seat-front">黑板／講臺</div>`;
  return `<div class="seat-history-preview ${snapshotView==="teacher"?"student-view":""}">${snapshotView==="teacher"?grid+front:front+grid}</div>`;
}
function previewSeatHistory(id){
  const x=data.seating.history.find(v=>v.id===id);if(!x)return;
  showModal("查看座位歷史",`<div class="history-preview-meta"><strong>${escapeHtml(x.label)}</strong><span>${new Date(x.at).toLocaleString("zh-TW")}｜${x.rows} × ${x.cols}｜${x.view==="student"?"學生視角":x.view==="teacher"?"教師視角":"舊版紀錄"}</span></div>${seatSnapshotHtml(x)}<div class="modal-actions"><button class="secondary" onclick="openSeatHistory()">返回歷史</button><button class="primary" onclick="restoreSeatHistory('${x.id}')">恢復此版本</button></div>`);
}
function restoreSeatHistory(id){
  const x=data.seating.history.find(v=>v.id===id);if(!x||!confirm("確定恢復這份座位配置嗎？目前座位會先自動備份。"))return;
  const snapshot={rows:x.rows,cols:x.cols,slots:[...x.slots],blocked:Array.isArray(x.blocked)?[...x.blocked]:Array(x.rows*x.cols).fill(false),view:x.view==="student"?"student":x.view==="teacher"?"teacher":data.seating.view};
  createSeatHistorySnapshot("恢復前自動備份");
  data.seating.rows=snapshot.rows;data.seating.cols=snapshot.cols;data.seating.slots=snapshot.slots;data.seating.blocked=snapshot.blocked;data.seating.view=snapshot.view;
  saveData();closeModal();toast("已恢復座位配置");
}
function deleteSeatHistory(id){if(!confirm("確定刪除這份座位歷史嗎？"))return;data.seating.history=data.seating.history.filter(x=>x.id!==id);saveData();openSeatHistory()}
function normalizeSeating(){
  if(!data.seating||typeof data.seating!=="object")data.seating={rows:5,cols:3,slots:[],blocked:[],view:"teacher",rules:[],history:[]};
  data.seating.rows=Math.max(1,Math.min(10,Number(data.seating.rows)||5));
  data.seating.cols=Math.max(1,Math.min(10,Number(data.seating.cols)||3));
  const count=data.seating.rows*data.seating.cols;
  const valid=new Set(data.students.map(s=>s.id)),used=new Set();
  const old=Array.isArray(data.seating.slots)?data.seating.slots:[];
  data.seating.slots=Array.from({length:count},(_,i)=>{
    const id=old[i];
    if(id&&valid.has(id)&&!used.has(id)){used.add(id);return id}
    return null;
  });
  const oldBlocked=Array.isArray(data.seating.blocked)?data.seating.blocked:[];
  data.seating.blocked=Array.from({length:count},(_,i)=>oldBlocked[i]===true);
  data.seating.view=data.seating.view==="student"?"student":"teacher";
  if(!Array.isArray(data.seating.rules))data.seating.rules=[];
  if(!Array.isArray(data.seating.history))data.seating.history=[];
}

function unmountSeatModule(){
  const grid=document.getElementById("seatGrid");
  if(grid){grid.replaceChildren();grid.style.gridTemplateColumns="";}
  const room=document.getElementById("seatRoom");
  seatPositionRevealed=new Set();
  const panel=document.getElementById("seatCardPanel");
  if(panel)panel.replaceChildren();
  document.body.classList.remove("seat-presentation-active");
  document.getElementById("seatPresentationToolbar")?.remove();
  if(room){
    room.classList.remove("presentation","seat-position-reveal","step-reveal","card-reveal","front-step-reveal","front-card-reveal","student-view");
    const front=room.querySelector(".seat-front"),wrap=room.querySelector(".seat-presentation-stage");
    if(front&&wrap)room.append(front,wrap);
  }
}

function renderSeats(){
  const grid=document.getElementById("seatGrid");if(!grid)return;
  normalizeSeating();
  const s=data.seating, order=[...Array(s.slots.length).keys()];
  if(s.view==="teacher")order.reverse();
  grid.style.gridTemplateColumns=`repeat(${s.cols},minmax(0,1fr))`;
  grid.innerHTML=order.map(index=>{
    const student=data.students.find(x=>x.id===s.slots[index]),blocked=s.blocked[index]===true;
    return `<div class="seat-slot ${blocked?"blocked":student?"occupied":"empty"}" data-seat-index="${index}" ${student?`data-student-id="${student.id}"`:""} draggable="${!blocked&&student?"true":"false"}">
      ${blocked?`<span class="seat-blocked-label">已封鎖</span>`:student?`<div class="seat-flip-inner"><div class="seat-flip-face seat-flip-front" aria-hidden="true"><span class="seat-mystery-mark">？</span></div><div class="seat-flip-face seat-flip-back"><div class="seat-number">${String(student.number).padStart(2,"0")}</div><strong>${escapeHtml(student.name)}</strong></div></div>`:`<span>空位</span>`}
    </div>`;
  }).join("");
  const rows=document.getElementById("seatRows"),cols=document.getElementById("seatCols");
  if(rows)rows.value=s.rows;if(cols)cols.value=s.cols;
  const room=document.getElementById("seatRoom");
  if(room){
    room.classList.toggle("student-view",s.view==="teacher");
    const front=room.querySelector(".seat-front"),wrap=room.querySelector(".seat-presentation-stage");
    if(front&&wrap){
      if(s.view==="teacher"){room.append(wrap,front)}
      else{room.append(front,wrap)}
    }
  }
  const vb=document.getElementById("seatViewBtn");if(vb)vb.textContent=s.view==="teacher"?"切換學生視角":"切換教師視角";
  if(room?.classList.contains("presentation")){
    renderSeatCardPanel();
    syncSeatRevealAccessibility();
  }
  grid.querySelectorAll(".seat-slot").forEach(el=>{
    el.addEventListener("click",()=>{
      const room=document.getElementById("seatRoom");
      if(room?.classList.contains("presentation")){revealSeatAt(Number(el.dataset.seatIndex));return;}
      toggleSeatBlocked(Number(el.dataset.seatIndex));
    });
    el.addEventListener("keydown",e=>{
      if((e.key==="Enter"||e.key===" ")&&document.getElementById("seatRoom")?.classList.contains("presentation")&&el.classList.contains("occupied")){
        e.preventDefault();revealSeatAt(Number(el.dataset.seatIndex));
      }
    });
    el.addEventListener("dragstart",e=>{if(document.getElementById("seatRoom")?.classList.contains("presentation")){e.preventDefault();return;}if(!el.classList.contains("occupied"))return;e.dataTransfer.setData("text/plain",el.dataset.seatIndex);el.classList.add("dragging")});
    el.addEventListener("dragend",()=>el.classList.remove("dragging"));
    el.addEventListener("dragover",e=>{if(el.classList.contains("blocked"))return;e.preventDefault();el.classList.add("drag-over")});
    el.addEventListener("dragleave",()=>el.classList.remove("drag-over"));
    el.addEventListener("drop",e=>{if(el.classList.contains("blocked"))return;e.preventDefault();el.classList.remove("drag-over");const from=Number(e.dataTransfer.getData("text/plain")),to=Number(el.dataset.seatIndex);moveSeat(from,to)});
  });
}
function toggleSeatBlocked(index){
  normalizeSeating();if(!Number.isInteger(index)||index<0||index>=data.seating.slots.length)return;
  const blocking=!data.seating.blocked[index];
  if(blocking&&data.seating.slots[index]){
    if(!confirm("這個座位目前有學生。封鎖後會將學生移出座位，確定要封鎖嗎？"))return;
    data.seating.slots[index]=null;
  }
  data.seating.blocked[index]=blocking;
  saveData();
  toast(blocking?"已封鎖此座位，不會加入隨機分配":"已解除座位封鎖");
}
function moveSeat(from,to){
  normalizeSeating();if(!Number.isInteger(from)||!Number.isInteger(to)||from===to||data.seating.blocked[from]||data.seating.blocked[to])return;
  [data.seating.slots[from],data.seating.slots[to]]=[data.seating.slots[to],data.seating.slots[from]];
  saveData();
}
function applySeatGrid(){
  normalizeSeating();
  const rows=Math.max(1,Math.min(10,Number(document.getElementById("seatRows")?.value)||5));
  const cols=Math.max(1,Math.min(10,Number(document.getElementById("seatCols")?.value)||3));
  if(rows*cols<data.students.length&&!confirm(`目前只有 ${rows*cols} 個座位，但班上有 ${data.students.length} 位學生。仍要套用嗎？`))return;
  data.seating.rows=rows;data.seating.cols=cols;normalizeSeating();saveData();
}
function normalizeLegacySeatRules(){
  normalizeSeating();
  const before=data.seating.rules.length;
  data.seating.rules=data.seating.rules.filter(r=>!["horizontal","orthogonal","front"].includes(r.kind));
  return data.seating.rules.length!==before;
}
function shuffleArray(arr){
  const out=[...arr];
  for(let i=out.length-1;i>0;i--){const k=Math.floor(Math.random()*(i+1));[out[i],out[k]]=[out[k],out[i]]}
  return out;
}
function seatAllowedByIndividualRules(studentId,index,rules,rows,cols){
  const rc=seatCoords(index,cols);
  for(const rule of rules){
    const ids=seatRuleIds(rule);
    if(!ids.includes(studentId))continue;
    if(rule.kind==="fixedSeat"&&index!==Number(rule.seatIndex))return false;
    if(rule.kind==="front2"&&rc.r>Math.min(1,rows-1))return false;
    if(rule.kind==="back2"&&rc.r<Math.max(0,rows-2))return false;
    if(rule.kind==="noCorner"){
      const corners=new Set([0,cols-1,(rows-1)*cols,rows*cols-1]);
      if(corners.has(index))return false;
    }
  }
  return true;
}
function seatAround8Conflict(studentId,index,slots,rules,cols){
  const A=seatCoords(index,cols);
  for(const rule of rules.filter(r=>r.kind==="around8")){
    const ids=seatRuleIds(rule);if(!ids.includes(studentId))continue;
    for(let i=0;i<slots.length;i++){
      if(!slots[i]||!ids.includes(slots[i]))continue;
      const B=seatCoords(i,cols);
      if(Math.max(Math.abs(A.r-B.r),Math.abs(A.c-B.c))===1)return true;
    }
  }
  return false;
}
function buildAdjacentCandidates(ids,availableSet,rules,rows,cols){
  const candidates=[];
  for(let r=0;r<rows;r++){
    for(let start=0;start<=cols-ids.length;start++){
      const seats=Array.from({length:ids.length},(_,i)=>r*cols+start+i);
      if(seats.every(i=>availableSet.has(i)))candidates.push(seats);
    }
  }
  return shuffleArray(candidates);
}
function solveSeatAssignment(){
  normalizeSeating();normalizeLegacySeatRules();
  const {rows,cols,blocked}=data.seating,count=rows*cols;
  const rules=data.seating.rules.filter(r=>r.enabled!==false);
  const students=data.students.map(s=>s.id),studentSet=new Set(students);
  const slots=Array(count).fill(null);
  const available=new Set([...Array(count).keys()].filter(i=>blocked[i]!==true));
  if(available.size<students.length)return null;

  // 將所有規則先正規化成「學生 -> 個別限制」與相鄰群組。
  const fixed=new Map(),aroundGroups=[],checkerboardGroups=[],adjacentGroups=[];
  for(const rule of rules){
    const ids=seatRuleIds(rule).filter(id=>studentSet.has(id));
    if(rule.kind==="fixedSeat"){
      if(ids.length!==1)return null;
      const idx=Number(rule.seatIndex),id=ids[0];
      if(!Number.isInteger(idx)||idx<0||idx>=count||blocked[idx])return null;
      if(fixed.has(id)&&fixed.get(id)!==idx)return null;
      fixed.set(id,idx);
    }else if(rule.kind==="around8"&&ids.length>1)aroundGroups.push(new Set(ids));
    else if(rule.kind==="checkerboard"&&ids.length>1)checkerboardGroups.push(new Set(ids));
    else if(rule.kind==="horizontalAdjacent"&&ids.length>1)adjacentGroups.push([...new Set(ids)]);
  }

  // 同一座位不可指定給不同學生。
  const fixedSeatOwner=new Map();
  for(const [id,idx] of fixed){
    if(fixedSeatOwner.has(idx)&&fixedSeatOwner.get(idx)!==id)return null;
    fixedSeatOwner.set(idx,id);
  }

  function individualAllowed(id,idx){
    if(fixed.has(id)&&fixed.get(id)!==idx)return false;
    return seatAllowedByIndividualRules(id,idx,rules,rows,cols);
  }
  function aroundConflict(id,idx){
    const A=seatCoords(idx,cols);
    for(const group of aroundGroups){
      if(!group.has(id))continue;
      for(let i=0;i<slots.length;i++){
        if(!slots[i]||!group.has(slots[i]))continue;
        const B=seatCoords(i,cols);
        if(Math.max(Math.abs(A.r-B.r),Math.abs(A.c-B.c))===1)return true;
      }
    }
    return false;
  }
  function checkerboardConflict(id,idx){
    const A=seatCoords(idx,cols);
    for(const group of checkerboardGroups){
      if(!group.has(id))continue;
      for(let i=0;i<slots.length;i++){
        if(!slots[i]||!group.has(slots[i]))continue;
        const B=seatCoords(i,cols);
        if(Math.abs(A.r-B.r)+Math.abs(A.c-B.c)===1)return true;
      }
    }
    return false;
  }
  function adjacentFeasible(group){
    const placed=group.filter(id=>slots.includes(id));
    if(!placed.length)return true;
    const positions=placed.map(id=>slots.indexOf(id)),coords=positions.map(i=>seatCoords(i,cols));
    if(coords.some(x=>x.r!==coords[0].r))return false;
    const row=coords[0].r;
    // 整組最後必須能塞進同一排的一段連續區間；枚舉仍可能成立的區間。
    for(let start=0;start<=cols-group.length;start++){
      const segment=Array.from({length:group.length},(_,k)=>row*cols+start+k);
      if(positions.some(p=>!segment.includes(p)))continue;
      let ok=true;
      for(const idx of segment){
        const occupant=slots[idx];
        if(occupant&&!group.includes(occupant)){ok=false;break}
        if(!occupant&&!available.has(idx)){ok=false;break}
      }
      if(ok)return true;
    }
    return false;
  }
  function allAdjacentFeasible(id){
    for(const group of adjacentGroups)if(group.includes(id)&&!adjacentFeasible(group))return false;
    return true;
  }

  // 固定座位先落位；此時也立刻驗證其他個別限制與八格限制。
  for(const [id,idx] of shuffleArray([...fixed.entries()])){
    if(!available.has(idx)||!individualAllowed(id,idx)||aroundConflict(id,idx)||checkerboardConflict(id,idx))return null;
    slots[idx]=id;available.delete(idx);
  }
  for(const group of adjacentGroups)if(!adjacentFeasible(group))return null;

  const unplaced=()=>students.filter(id=>!slots.includes(id));
  let nodes=0;
  const NODE_LIMIT=120000;

  function candidateSeats(id){
    return shuffleArray([...available].filter(idx=>{
      if(!individualAllowed(id,idx)||aroundConflict(id,idx)||checkerboardConflict(id,idx))return false;
      slots[idx]=id;available.delete(idx);
      const ok=allAdjacentFeasible(id);
      slots[idx]=null;available.add(idx);
      return ok;
    }));
  }

  function dfs(){
    if(++nodes>NODE_LIMIT)return false;
    const remaining=unplaced();
    if(!remaining.length)return !violatesSeatRules(slots);

    // MRV：每一步重新計算候選，讓固定座位、相鄰群組與八格規則可自由交疊。
    let chosen=null,candidates=null;
    for(const id of shuffleArray(remaining)){
      const cand=candidateSeats(id);
      if(!cand.length)return false;
      if(candidates===null||cand.length<candidates.length){chosen=id;candidates=cand;if(cand.length===1)break}
    }
    for(const idx of candidates){
      slots[idx]=chosen;available.delete(idx);
      if(allAdjacentFeasible(chosen)&&dfs())return true;
      slots[idx]=null;available.add(idx);
    }
    return false;
  }
  return dfs()?[...slots]:null;
}
let seatCandidates=[];
let seatCandidatesClassId=null;

function seatCandidateSnapshot(slots,index){
  return {
    id:uid("sc"),
    label:`候選 ${index+1}`,
    rows:data.seating.rows,
    cols:data.seating.cols,
    slots:[...slots],
    blocked:[...data.seating.blocked],
    view:data.seating.view
  };
}
function openSeatCandidates(){
  normalizeSeating();
  if(seatCandidatesClassId!==activeClassId){
    seatCandidates=[];
    seatCandidatesClassId=activeClassId;
  }
  showModal("產生候選座位",`
    <div class="seat-candidate-create">
      <div>
        <strong>一次產生多組座位配置</strong>
        <p class="muted">每一組都會套用目前啟用的座位規則；候選不會改動正式座位，選擇「套用」後才會生效。</p>
      </div>
      <label><span>候選數量</span>
        <select id="seatCandidateCount">
          <option value="3">3 組</option>
          <option value="5" selected>5 組</option>
          <option value="10">10 組</option>
        </select>
      </label>
      <button class="primary" type="button" onclick="generateSeatCandidates()">開始產生</button>
    </div>
    <div id="seatCandidateResults">${seatCandidates.length?seatCandidateListHtml():`<div class="empty">尚未產生候選座位。</div>`}</div>
  `);
}
function candidateSignature(slots){return slots.map(x=>x||"-").join("|")}
function generateSeatCandidates(){
  normalizeSeating();normalizeLegacySeatRules();
  const requested=Math.max(1,Math.min(10,Number(document.getElementById("seatCandidateCount")?.value)||5));
  const count=data.seating.rows*data.seating.cols;
  const availableCount=[...Array(count).keys()].filter(i=>!data.seating.blocked[i]).length;
  if(availableCount<data.students.length){toast(`可分配座位不足：目前有 ${availableCount} 個未封鎖座位，班上有 ${data.students.length} 位學生`);return}
  const found=[],seen=new Set();
  const currentSig=candidateSignature(data.seating.slots);
  let attempts=0,maxAttempts=Math.max(12,requested*6);
  while(found.length<requested && attempts++<maxAttempts){
    const slots=solveSeatAssignment();
    if(!slots)break;
    const sig=candidateSignature(slots);
    if(!seen.has(sig)&&sig!==currentSig){seen.add(sig);found.push(seatCandidateSnapshot(slots,found.length))}
  }
  seatCandidates=found;
  seatCandidatesClassId=activeClassId;
  const area=document.getElementById("seatCandidateResults");
  if(area)area.innerHTML=found.length?seatCandidateListHtml():`<div class="empty">目前規則無法產生新的候選配置，請調整規則後再試一次。</div>`;
  if(found.length<requested&&found.length)toast(`已產生 ${found.length} 組不同候選`);
}
function seatCandidateListHtml(){
  return `<div class="seat-candidate-list">${seatCandidates.map((x,i)=>`
    <article class="seat-candidate-card">
      <div class="seat-candidate-head"><strong>${escapeHtml(x.label)}</strong><span>${x.rows} × ${x.cols}</span></div>
      ${seatSnapshotHtml(x)}
      <div class="seat-candidate-actions">
        <button class="secondary" type="button" onclick="removeSeatCandidate('${x.id}')">取消候選</button>
        <button class="primary" type="button" onclick="applySeatCandidate('${x.id}')">套用此配置</button>
      </div>
    </article>`).join("")}</div>`;
}
function removeSeatCandidate(id){
  seatCandidates=seatCandidates.filter(x=>x.id!==id);
  seatCandidates.forEach((x,i)=>x.label=`候選 ${i+1}`);
  const area=document.getElementById("seatCandidateResults");
  if(area)area.innerHTML=seatCandidates.length?seatCandidateListHtml():`<div class="empty">目前沒有候選座位。</div>`;
}
function applySeatCandidate(id){
  if(seatCandidatesClassId!==activeClassId){seatCandidates=[];seatCandidatesClassId=activeClassId;toast("候選座位已失效，請重新產生");openSeatCandidates();return}
  const x=seatCandidates.find(v=>v.id===id);if(!x)return;
  if(data.seating.slots.some(Boolean))createSeatHistorySnapshot("套用候選前");
  data.seating.rows=x.rows;data.seating.cols=x.cols;data.seating.slots=[...x.slots];data.seating.blocked=[...x.blocked];data.seating.view=x.view;
  seatCandidates=[];
  seatCandidatesClassId=activeClassId;
  saveData();closeModal();toast("已套用候選座位配置");
}

function randomizeSeats(){
  normalizeSeating();
  const legacyChanged=normalizeLegacySeatRules();
  const count=data.seating.rows*data.seating.cols;
  const availableCount=[...Array(count).keys()].filter(i=>!data.seating.blocked[i]).length;
  if(availableCount<data.students.length){toast(`可分配座位不足：目前有 ${availableCount} 個未封鎖座位，班上有 ${data.students.length} 位學生`);return}
  const old=[...data.seating.slots],best=solveSeatAssignment();
  if(!best){if(legacyChanged)saveData();toast("目前座位格局與啟用規則彼此衝突，無法完成分配，請調整規則。");return}
  if(old.some(Boolean)){data.seating.history.unshift({id:uid("sh"),at:new Date().toISOString(),label:"隨機分配前",rows:data.seating.rows,cols:data.seating.cols,slots:old,blocked:[...data.seating.blocked]});data.seating.history=data.seating.history.slice(0,20)}
  data.seating.slots=best;saveData();toast("已依啟用規則完成座位分配");
}
function exportSeatPng(){
  normalizeSeating();
  if(!data.seating.slots.some(Boolean)){toast("目前沒有座位可以匯出");return}
  const s=data.seating;
  const view=s.view;
  const order=[...Array(s.rows*s.cols).keys()];
  if(view==="teacher")order.reverse();
  const cellW=150,cellH=92,gap=14,pad=44,titleH=100,frontH=58;
  const gridW=s.cols*cellW+(s.cols-1)*gap;
  const gridH=s.rows*cellH+(s.rows-1)*gap;
  const width=Math.max(760,gridW+pad*2),height=titleH+frontH+gridH+pad*2+30;
  const canvas=document.createElement("canvas"),scale=2;
  canvas.width=width*scale;canvas.height=height*scale;
  const ctx=canvas.getContext("2d");ctx.scale(scale,scale);
  ctx.fillStyle="#f7f8fb";ctx.fillRect(0,0,width,height);
  ctx.textAlign="center";ctx.textBaseline="middle";
  ctx.fillStyle="#1f2937";ctx.font="700 28px sans-serif";
  ctx.fillText(`${data.class.name||"班級"}｜座位表`,width/2,42);
  ctx.fillStyle="#6b7280";ctx.font="16px sans-serif";
  ctx.fillText(view==="teacher"?"教師視角":"學生視角",width/2,74);
  const gridX=(width-gridW)/2;
  const frontY=view==="teacher"?titleH+gridH+24:titleH;
  ctx.fillStyle="#e6ece9";roundRectCanvas(ctx,width*.18,frontY,width*.64,42,8);ctx.fill();
  ctx.fillStyle="#40554d";ctx.font="700 18px sans-serif";ctx.fillText("黑板／講臺",width/2,frontY+21);
  const gridY=view==="teacher"?titleH:titleH+frontH;
  order.forEach((idx,pos)=>{
    const r=Math.floor(pos/s.cols),col=pos%s.cols,x=gridX+col*(cellW+gap),y=gridY+r*(cellH+gap);
    const blocked=s.blocked[idx]===true,student=data.students.find(v=>v.id===s.slots[idx]);
    ctx.fillStyle=blocked?"#eceff3":"#ffffff";ctx.strokeStyle=blocked?"#c9ced6":"#cfd7e3";ctx.lineWidth=2;
    roundRectCanvas(ctx,x,y,cellW,cellH,12);ctx.fill();ctx.stroke();
    if(blocked){ctx.fillStyle="#8b93a1";ctx.font="15px sans-serif";ctx.fillText("已封鎖",x+cellW/2,y+cellH/2)}
    else if(student){
      ctx.fillStyle="#64748b";ctx.font="700 14px sans-serif";ctx.fillText(String(student.number).padStart(2,"0"),x+cellW/2,y+27);
      ctx.fillStyle="#1f2937";ctx.font="700 18px sans-serif";ctx.fillText(student.name,x+cellW/2,y+57);
    }
  });
  const link=document.createElement("a");
  const date=localDateString();
  link.download=`${(data.class.name||"班級").replace(/[\\\\/:*?"<>|]/g,"-")}-座位表-${date}.png`;
  link.href=canvas.toDataURL("image/png");link.click();
  toast("座位表 PNG 已產生");
}
function roundRectCanvas(ctx,x,y,w,h,r){
  const rr=Math.min(r,w/2,h/2);
  ctx.beginPath();ctx.moveTo(x+rr,y);ctx.arcTo(x+w,y,x+w,y+h,rr);ctx.arcTo(x+w,y+h,x,y+h,rr);ctx.arcTo(x,y+h,x,y,rr);ctx.arcTo(x,y,x+w,y,rr);ctx.closePath();
}

function clearSeats(){
  if(!confirm("確定要清空目前座位安排嗎？"))return;
  normalizeSeating();data.seating.slots=Array(data.seating.rows*data.seating.cols).fill(null);saveData();
}
function toggleSeatView(){normalizeSeating();data.seating.view=data.seating.view==="teacher"?"student":"teacher";saveData()}
// v2.95: Bi-directional reveal. Both student name cards and seat positions
// refer to the SAME, position-based, UI-only Set. Nothing is saved to class data.
let seatPositionRevealed=new Set();
function renderSeatCardPanel(){
  const panel=document.getElementById("seatCardPanel");
  const room=document.getElementById("seatRoom");
  if(!panel||!room?.classList.contains("presentation"))return;
  const assigned=data.students.filter(student=>data.seating.slots.some((id,index)=>
    id===student.id && data.seating.blocked[index]!==true
  )).sort((a,b)=>Number(a.number)-Number(b.number));
  panel.innerHTML=`<div class="seat-card-panel-head"><strong>學生字卡</strong>
      <span id="seatCardProgress" aria-live="polite"></span></div>
      <p class="seat-card-hint">點選姓名或座位，都能揭曉同一個位置</p>
      <div class="seat-card-list">${assigned.map(student=>{
        const index=data.seating.slots.indexOf(student.id);
        return `<button type="button" class="seat-student-card" data-seat-card-index="${index}"
          aria-label="揭曉 ${escapeHtml(String(student.number))} 號 ${escapeHtml(student.name)} 的座位">
          <span class="seat-student-card-inner">
            <span class="seat-student-card-front"><b>${escapeHtml(String(student.number).padStart(2,"0"))}</b>${escapeHtml(student.name)}</span>
            <span class="seat-student-card-back">已揭曉</span>
          </span></button>`;
      }).join("")||`<div class="empty">目前尚未分配座位。</div>`}</div>`;
  panel.querySelectorAll("[data-seat-card-index]").forEach(button=>{
    button.addEventListener("click",()=>revealSeatAt(Number(button.dataset.seatCardIndex)));
  });
}
function syncSeatRevealAccessibility(){
  const room=document.getElementById("seatRoom");
  const presenting=!!room?.classList.contains("presentation");
  room?.querySelectorAll(".seat-slot").forEach(el=>{
    const occupied=el.classList.contains("occupied");
    const index=Number(el.dataset.seatIndex);
    const revealed=presenting&&occupied&&seatPositionRevealed.has(index);
    el.classList.toggle("revealed",revealed);
    el.draggable=!presenting&&occupied&&!el.classList.contains("blocked");
    if(presenting&&occupied){
      el.setAttribute("role","button");
      el.tabIndex=revealed?-1:0;
      el.setAttribute("aria-label",revealed?"此座位已揭曉":"揭曉這個座位");
    }else{
      el.removeAttribute("role");el.removeAttribute("tabindex");el.removeAttribute("aria-label");
    }
    const back=el.querySelector(".seat-flip-back");
    if(back)back.setAttribute("aria-hidden",presenting&&!revealed?"true":"false");
  });
  // Also flip the corresponding name card when the seat itself was clicked.
  room?.querySelectorAll("[data-seat-card-index]").forEach(card=>{
    const revealed=presenting&&seatPositionRevealed.has(Number(card.dataset.seatCardIndex));
    card.classList.toggle("flipped",revealed);
    card.disabled=revealed;
    card.setAttribute("aria-label",revealed?"此學生座位已揭曉":"點選學生姓名揭曉座位");
  });
  const total=room?.querySelectorAll(".seat-slot.occupied").length||0;
  const count=seatPositionRevealed.size;
  const cardProgress=document.getElementById("seatCardProgress");
  if(cardProgress)cardProgress.textContent=`${Math.min(count,total)}／${total} 已揭曉`;
  const status=document.getElementById("seatRevealStatus");
  if(status)status.textContent=`已揭曉 ${Math.min(count,total)}／${total} 個座位`;
  const all=document.getElementById("seatRevealAllBtn");
  if(all)all.disabled=count>=total||total===0;
  const reset=document.getElementById("seatRevealResetBtn");
  if(reset)reset.disabled=count===0;
}
function revealSeatAt(index){
  const room=document.getElementById("seatRoom");
  if(!room?.classList.contains("presentation")||!Number.isInteger(index)||seatPositionRevealed.has(index))return;
  const seat=[...room.querySelectorAll(".seat-slot.occupied")].find(el=>Number(el.dataset.seatIndex)===index);
  if(!seat)return; // blocked and empty slots never reveal
  seatPositionRevealed.add(index);
  syncSeatRevealAccessibility();
}
function revealAllSeats(){
  const room=document.getElementById("seatRoom");
  if(!room?.classList.contains("presentation"))return;
  room.querySelectorAll(".seat-slot.occupied").forEach(el=>seatPositionRevealed.add(Number(el.dataset.seatIndex)));
  syncSeatRevealAccessibility();
}
function hideAllSeats(){
  if(!document.getElementById("seatRoom")?.classList.contains("presentation"))return;
  seatPositionRevealed.clear();
  syncSeatRevealAccessibility();
}
function toggleSeatPresentation(forceOff=false){
  const room=document.getElementById("seatRoom");if(!room)return;
  const entering=forceOff===true?false:!room.classList.contains("presentation");
  room.classList.toggle("presentation",entering);
  room.classList.toggle("seat-position-reveal",entering);
  room.classList.remove("step-reveal","card-reveal","front-step-reveal","front-card-reveal");
  document.body.classList.toggle("seat-presentation-active",entering);
  const trigger=document.getElementById("seatPresentationBtn");
  if(trigger)trigger.textContent=entering?"展示中":"座位揭曉展示";
  seatPositionRevealed.clear();
  const old=document.getElementById("seatPresentationToolbar");
  if(entering){
    renderSeatCardPanel();
    if(!old){
      const toolbar=document.createElement("div");
      toolbar.id="seatPresentationToolbar";
      toolbar.className="seat-presentation-toolbar";
      toolbar.innerHTML=`<button type="button" class="seat-presentation-back" id="seatPresentationBackBtn">← 返回</button>
        <div class="seat-reveal-actions"><span class="seat-reveal-status" id="seatRevealStatus" aria-live="polite"></span>
          <button type="button" class="secondary" id="seatRevealAllBtn">全部揭曉</button>
          <button type="button" class="secondary" id="seatRevealResetBtn">重新隱藏</button></div>`;
      room.prepend(toolbar);
      toolbar.querySelector("#seatPresentationBackBtn").addEventListener("click",()=>toggleSeatPresentation(true));
      toolbar.querySelector("#seatRevealAllBtn").addEventListener("click",revealAllSeats);
      toolbar.querySelector("#seatRevealResetBtn").addEventListener("click",hideAllSeats);
    }
  }else{
    old?.remove();
    trigger?.focus({preventScroll:true});
  }
  syncSeatRevealAccessibility();
}
// v2.79: attendance and homework linkage. Dates are local YYYY-MM-DD strings.
function isSchoolDay(dateStr){
  const entry=(data.schoolCalendar||[]).filter(x=>x.date===dateStr&&x.type!=="event").at(-1);
  if(entry)return entry.type==="school";
  const [y,m,d]=String(dateStr).split("-").map(Number);
  const dt=new Date(y,m-1,d,12);
  return dt.getFullYear()===y&&dt.getMonth()===m-1&&dt.getDate()===d&&dt.getDay()!==0&&dt.getDay()!==6;
}
function previousSchoolDay(dateStr){
  const parts=String(dateStr||"").split("-").map(Number);
  if(parts.length!==3||parts.some(n=>!Number.isFinite(n)))return "";
  const d=new Date(parts[0],parts[1]-1,parts[2],12);
  if(d.getFullYear()!==parts[0]||d.getMonth()!==parts[1]-1||d.getDate()!==parts[2])return "";
  for(let i=0;i<370;i++){
    d.setDate(d.getDate()-1);
    const date=localDateString(d);
    if(isSchoolDay(date))return date;
  }
  return "";
}
function reconcileCalendarLeaveRecords(){
  // A single reconciliation prevents leave and overdue rules from undoing each other.
  return markPastPendingAssignmentsMissing(data);
}
const SCHOOL_CALENDAR_TYPES={holiday:"不上課／放假",school:"正常上課／補課",event:"一般活動（不影響上課）"};
function calendarNotices(){
  return (data.schoolCalendar||[]).filter(e=>e.announce).map(e=>({
    id:`calendar-${e.id}`,date:e.date,text:e.name,calendarId:e.id,createdAt:e.createdAt||""
  }));
}
function openSchoolCalendar(){
  const entries=[...(data.schoolCalendar||[])].sort((a,b)=>b.date.localeCompare(a.date));
  showModal("班級上課日曆",`
    <div class="school-calendar-panel">
      <p class="muted">週一至週五預設上課、週末預設休息；可自行設定國定假日、學校放假與補課日。此版本不會自動下載官方假日。</p>
      <form id="schoolCalendarForm" class="calendar-entry-form">
        <label>項目名稱<input id="calendarName" maxlength="80" placeholder="例如：國慶日補假" required></label>
        <label>日期<input id="calendarDate" type="date" value="${localDateString()}" required></label>
        <label>日期類型<select id="calendarType"><option value="holiday">不上課／放假</option><option value="school">正常上課／補課</option><option value="event">一般活動（不影響上課）</option></select></label>
        <label class="calendar-announce"><input id="calendarAnnounce" type="checkbox"> 同步顯示於公告區</label>
        <button class="primary" type="submit">＋ 新增項目</button>
      </form>
      <div class="calendar-entry-list">${entries.length?entries.map(e=>`
        <div class="calendar-entry"><div><strong>${escapeHtml(e.name)}</strong><div class="muted">${escapeHtml(e.date)} · ${SCHOOL_CALENDAR_TYPES[e.type]||"一般活動"} · ${e.announce?"同步公告":"不公告"}</div></div>
        <div class="calendar-entry-actions"><button type="button" class="secondary" onclick="editSchoolCalendar('${e.id}')">編輯</button><button type="button" class="ghost-danger" onclick="deleteSchoolCalendar('${e.id}')">刪除</button></div></div>`).join(""):"<p class='muted'>尚無特殊日期設定。</p>"}</div>
    </div>`);
  document.getElementById("schoolCalendarForm").addEventListener("submit",e=>{
    e.preventDefault();
    const name=document.getElementById("calendarName").value.trim();
    const date=document.getElementById("calendarDate").value;
    const type=document.getElementById("calendarType").value;
    const announce=document.getElementById("calendarAnnounce").checked;
    if(!name||!date||!SCHOOL_CALENDAR_TYPES[type])return;
    if(type!=="event"&&(data.schoolCalendar||[]).some(x=>x.date===date&&x.type!=="event")){
      toast("該日期已有上課／放假設定，請編輯既有項目");return;
    }
    data.schoolCalendar ||= [];
    data.schoolCalendar.push({id:uid("cal"),name,date,type,announce,createdAt:new Date().toISOString()});
    reconcileCalendarLeaveRecords();persistActiveClass();renderTodayNotices();renderAttendance();openSchoolCalendar();toast("行事曆項目已新增");
  });
}
function editSchoolCalendar(id){
  const item=(data.schoolCalendar||[]).find(e=>e.id===id);if(!item)return;
  showModal("編輯行事曆項目",`<form id="editCalendarForm" class="calendar-entry-form">
    <label>項目名稱<input id="editCalendarName" value="${escapeAttr(item.name)}" maxlength="80" required></label>
    <label>日期<input id="editCalendarDate" type="date" value="${escapeAttr(item.date)}" required></label>
    <label>日期類型<select id="editCalendarType"><option value="holiday" ${item.type==="holiday"?"selected":""}>不上課／放假</option><option value="school" ${item.type==="school"?"selected":""}>正常上課／補課</option><option value="event" ${item.type==="event"?"selected":""}>一般活動（不影響上課）</option></select></label>
    <label class="calendar-announce"><input id="editCalendarAnnounce" type="checkbox" ${item.announce?"checked":""}> 同步顯示於公告區</label>
    <button class="primary" type="submit">儲存修改</button><button class="secondary" type="button" onclick="openSchoolCalendar()">返回</button></form>`);
  document.getElementById("editCalendarForm").addEventListener("submit",e=>{
    e.preventDefault();const name=document.getElementById("editCalendarName").value.trim();const date=document.getElementById("editCalendarDate").value;const type=document.getElementById("editCalendarType").value;
    if(!name||!date||!SCHOOL_CALENDAR_TYPES[type])return;
    if(type!=="event"&&data.schoolCalendar.some(x=>x.id!==id&&x.date===date&&x.type!=="event")){toast("該日期已有上課／放假設定");return;}
    Object.assign(item,{name,date,type,announce:document.getElementById("editCalendarAnnounce").checked});
    reconcileCalendarLeaveRecords();persistActiveClass();renderTodayNotices();renderAttendance();openSchoolCalendar();toast("行事曆與公告已同步更新");
  });
}
function deleteSchoolCalendar(id){
  if(!confirm("確定刪除此行事曆項目？對應公告也會同步移除。"))return;
  data.schoolCalendar=(data.schoolCalendar||[]).filter(e=>e.id!==id);
  reconcileCalendarLeaveRecords();persistActiveClass();renderTodayNotices();renderAttendance();openSchoolCalendar();toast("行事曆項目已刪除");
}

function applyLeaveMissing(studentId,leaveDate){
  // Reconcile the whole class so an overdue mark remains valid alongside leave.
  return markPastPendingAssignmentsMissing(data);
}
function revertLeaveMissing(studentId,leaveDate){
  // Called before attendance removal: remove this leave first so reconciliation
  // sees the final attendance state, while preserving unrelated overdue marks.
  data.attendance=(data.attendance||[]).filter(a=>!(a.studentId===studentId&&a.date===leaveDate&&a.status==="leave"));
  return markPastPendingAssignmentsMissing(data);
}
function applyAttendanceForAssignment(assignment){
  (data.attendance||[]).filter(entry=>entry.status==="leave"&&previousSchoolDay(entry.date)===assignment.date)
    .forEach(entry=>applyLeaveMissing(entry.studentId,entry.date));
}
// v2.79: point-in-time attendance audit and review invalidation.
function markAttendanceReviewChanged(date){
  const check=attendanceCheckForDate(date);
  if(check?.checkedAt){
    check.needsReview=true;
    check.lastChangedAt=new Date().toISOString();
  }
}
function stampAttendanceEntry(entry){
  entry.updatedAt=new Date().toISOString();
}
function formatAttendanceTimestamp(value){
  if(!value)return "尚無修改時間";
  const d=new Date(value);
  return Number.isNaN(d.getTime())?"尚無修改時間":d.toLocaleString("zh-TW",{hour12:false});
}
function setAttendance(studentId,status){
  const date=document.getElementById("attendanceDate")?.value;
  if(!date||!data.students.some(s=>s.id===studentId))return;
  if(!["present","leave","absent"].includes(status))return;
  data.attendance ||= [];
  const previous=data.attendance.find(a=>a.studentId===studentId&&a.date===date);
  if(previous?.status==="leave"&&status!=="leave")revertLeaveMissing(studentId,date);
  data.attendance=data.attendance.filter(a=>!(a.studentId===studentId&&a.date===date));
  if(status!=="present"){
    const entry=previous?.status===status
      ? {...previous,studentId,date,status}
      : {studentId,date,status};
    if(previous?.status!==status)stampAttendanceEntry(entry);
    data.attendance.push(entry);
  }
  if((previous?.status||"present")!==status)markAttendanceReviewChanged(date);
  markPastPendingAssignmentsMissing(data);
  persistActiveClass();
  renderStudents();
  if(status==="leave"){
    openAttendanceLeaveType(studentId,date);
  }else{
    toast(status==="absent"?"已登記缺席（不自動修改作業）":"已登記出席");
  }
}
function openAttendanceLeaveType(studentId,date){
  const student=data.students.find(s=>s.id===studentId);
  const entry=(data.attendance||[]).find(e=>e.studentId===studentId&&e.date===date&&e.status==="leave");
  if(!student||!entry)return;
  showModal("請假假別與備註",`<form id="attendanceLeaveForm" class="modal-form">
    <p class="muted">${escapeHtml(date)} · ${String(student.number).padStart(2,"0")} ${escapeHtml(student.name)}</p>
    <label>假別
      <select id="attendanceLeaveType"><option value="">未註記</option>${ATTENDANCE_LEAVE_TYPES.map(t=>`<option value="${escapeAttr(t)}" ${entry.leaveType===t?"selected":""}>${t}</option>`).join("")}</select>
    </label>
    <label>備註（選填）<textarea id="attendanceLeaveNote" rows="3" maxlength="200" placeholder="例如：上午請假、家長已通知">${escapeHtml(entry.note||"")}</textarea></label>
    <div class="modal-actions"><button type="button" class="secondary" onclick="closeModal()">稍後補充</button><button type="submit" class="primary">儲存請假資料</button></div>
  </form>`);
  document.getElementById("attendanceLeaveForm")?.addEventListener("submit",e=>{
    e.preventDefault();
    const current=(data.attendance||[]).find(x=>x.studentId===studentId&&x.date===date&&x.status==="leave");
    if(!current){hideModal();return;}
    const nextType=document.getElementById("attendanceLeaveType").value;
    const nextNote=document.getElementById("attendanceLeaveNote").value.trim().slice(0,200);
    if((current.leaveType||"")!==nextType||(current.note||"")!==nextNote){
      current.leaveType=nextType;
      current.note=nextNote;
      stampAttendanceEntry(current);
      markAttendanceReviewChanged(date);
    }
    persistActiveClass();
    hideModal();
    renderStudents();
    toast("請假假別與備註已儲存");
  });
}
function attendanceCheckForDate(date){
  return (data.attendanceChecks||[]).find(e=>e.date===date);
}
// Hold-to-reveal works for mouse, touch and Apple Pencil; release always hides.
function passwordEyeIcon(){
  return `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>`;
}
function showPasswordWhileHeld(event){
  if(event.pointerType==="mouse"&&event.button!==0)return;
  event.preventDefault();
  const button=event.currentTarget;
  const input=button.closest(".password-peek-wrap")?.querySelector("input");
  if(!input||input.disabled)return;
  input.type="text";
  button.setAttribute("aria-pressed","true");
  button.classList.add("is-revealing");
  try{button.setPointerCapture(event.pointerId);}catch(e){}
}
function hidePasswordAfterHold(event){
  const button=event.currentTarget;
  const input=button.closest(".password-peek-wrap")?.querySelector("input");
  if(input)input.type="password";
  button.setAttribute("aria-pressed","false");
  button.classList.remove("is-revealing");
  try{if(button.hasPointerCapture(event.pointerId))button.releasePointerCapture(event.pointerId);}catch(e){}
}
function markAttendanceChecked(){
  const date=document.getElementById("attendanceDate")?.value;
  if(!date)return;
  const classId=activeClassId;
  const check=attendanceCheckForDate(date);
  const title=check?.needsReview?"重新確認點名":"完成當日點名";
  showModal(title,`<form id="attendanceConfirmForm" class="modal-form">
    <p class="muted">${escapeHtml(date)} · 請輸入教師點名密碼，確認當日出缺席紀錄。</p>
    <label><span>教師密碼</span>
      <span class="password-peek-wrap"><input id="attendanceConfirmPassword" type="password" autocomplete="off" minlength="4" maxlength="12" required placeholder="請輸入教師密碼">
        <button type="button" class="password-peek-button" aria-label="按住顯示密碼" title="按住顯示密碼" onpointerdown="showPasswordWhileHeld(event)" onpointerup="hidePasswordAfterHold(event)" onpointercancel="hidePasswordAfterHold(event)" onpointerleave="hidePasswordAfterHold(event)" oncontextmenu="event.preventDefault()">${passwordEyeIcon()}</button>
      </span>
    </label>
    <div id="attendanceConfirmError" class="attendance-confirm-error" role="alert" aria-live="polite"></div>
    <div class="modal-actions"><button type="button" class="secondary" onclick="closeModal()">取消</button><button type="submit" class="primary">確認點名</button></div>
  </form>`);
  document.getElementById("attendanceConfirmForm")?.addEventListener("submit",event=>{
    event.preventDefault();
    if(activeClassId!==classId){hideModal();return;}
    const password=document.getElementById("attendanceConfirmPassword")?.value||"";
    if(password!==(data.settings?.attendancePassword||"1234")){
      document.getElementById("attendanceConfirmError").textContent="密碼不正確，請重新輸入。";
      document.getElementById("attendanceConfirmPassword").value="";
      document.getElementById("attendanceConfirmPassword").focus();
      return;
    }
    data.attendanceChecks ||= [];
    data.attendanceChecks=data.attendanceChecks.filter(e=>e.date!==date);
    data.attendanceChecks.push({date,checkedAt:new Date().toISOString(),needsReview:false});
    persistActiveClass();
    hideModal();
    renderAttendance();
    toast("已完成當日點名");
  });
  document.getElementById("attendanceConfirmPassword")?.focus();
}
function undoAttendanceChecked(){
  const date=document.getElementById("attendanceDate")?.value;
  data.attendanceChecks=(data.attendanceChecks||[]).filter(e=>e.date!==date);
  persistActiveClass();
  renderAttendance();
  toast("已取消點名完成標記");
}
// v2.79 出缺席紀錄：僅列出明確登記的請假／缺席，未登記者仍預設出席。
const ATTENDANCE_LABELS={present:"出席",leave:"請假",absent:"缺席"};
const ATTENDANCE_LEAVE_TYPES=["事假","病假","公假","喪假","生理假","其他"];
function openAttendanceHistory(){
  showModal("學生出缺席紀錄",`
    <div class="attendance-history">
      <p class="muted">可依學生及日期範圍查看已登記的請假、缺席紀錄，並補充假別及備註。未登記的日期預設為出席，不列入歷史清單。</p>
      <div class="attendance-history-filters">
        <label>學生<select id="attendanceHistoryStudent"><option value="">全班學生</option>${[...data.students].sort((a,b)=>a.number-b.number).map(s=>`<option value="${escapeAttr(s.id)}">${String(s.number).padStart(2,"0")} ${escapeHtml(s.name)}</option>`).join("")}</select></label>
        <label>起始日期<input id="attendanceHistoryFrom" type="date"></label>
        <label>結束日期<input id="attendanceHistoryTo" type="date"></label>
        <button type="button" class="secondary" id="attendanceHistoryReset">清除篩選</button>
      </div>
      <div class="attendance-day-review">
        <label>每日出席一覽日期 <input id="attendanceReviewDate" type="date" value="${escapeAttr(document.getElementById("attendanceDate")?.value||localDateString())}"></label>
        <div id="attendanceDaySummary" class="muted"></div>
        <div id="attendanceDayList" class="attendance-day-list"></div>
      </div>
      <div class="attendance-history-subtitle"><strong>請假與缺席歷史</strong></div>
      <div id="attendanceHistorySummary" class="muted"></div>
      <div id="attendanceHistoryList" class="attendance-history-list"></div>
    </div>`);
  for(const id of ["attendanceHistoryStudent","attendanceHistoryFrom","attendanceHistoryTo"]){
    document.getElementById(id)?.addEventListener("change",renderAttendanceHistory);
  }
  document.getElementById("attendanceHistoryReset")?.addEventListener("click",()=>{
    for(const id of ["attendanceHistoryStudent","attendanceHistoryFrom","attendanceHistoryTo"]){
      document.getElementById(id).value="";
    }
    renderAttendanceHistory();
  });
  document.getElementById("attendanceReviewDate")?.addEventListener("change",renderAttendanceDayReview);
  renderAttendanceDayReview();
  renderAttendanceHistory();
}
function renderAttendanceDayReview(){
  const list=document.getElementById("attendanceDayList");
  if(!list)return;
  const date=document.getElementById("attendanceReviewDate")?.value||localDateString();
  const entries=[...data.students].sort((a,b)=>a.number-b.number).map(student=>({
    student,attendance:(data.attendance||[]).find(e=>e.studentId===student.id&&e.date===date)
  }));
  const count=status=>entries.filter(e=>(e.attendance?.status||"present")===status).length;
  const check=attendanceCheckForDate(date);
  document.getElementById("attendanceDaySummary").textContent=
    `${date} · 出席 ${count("present")} 人 · 請假 ${count("leave")} 人 · 缺席 ${count("absent")} 人 · ${check?(check.needsReview?"已完成・有異動（待重新確認）":"已完成點名"):"尚未完成點名"}${check?.checkedAt?" · 完成時間 "+formatAttendanceTimestamp(check.checkedAt):""}`;
  list.innerHTML=entries.map(({student,attendance})=>{
    const status=attendance?.status||"present";
    return `<div class="attendance-day-student"><span>${String(student.number).padStart(2,"0")} ${escapeHtml(student.name)}</span><span class="attendance-history-tag ${status}">${ATTENDANCE_LABELS[status]||"出席"}${status==="leave"&&attendance?.leaveType?" · "+escapeHtml(attendance.leaveType):""}</span></div>`;
  }).join("")||'<p class="muted">尚未建立學生名單。</p>';
}
function renderAttendanceHistory(){
  const list=document.getElementById("attendanceHistoryList");
  if(!list)return;
  const studentId=document.getElementById("attendanceHistoryStudent")?.value||"";
  const from=document.getElementById("attendanceHistoryFrom")?.value||"";
  const to=document.getElementById("attendanceHistoryTo")?.value||"";
  const students=new Map(data.students.map(s=>[s.id,s]));
  const entries=(data.attendance||[]).filter(e=>
    students.has(e.studentId)&&["leave","absent"].includes(e.status)&&
    (!studentId||e.studentId===studentId)&&(!from||e.date>=from)&&(!to||e.date<=to)
  ).sort((a,b)=>b.date.localeCompare(a.date)||
    (students.get(a.studentId).number-students.get(b.studentId).number));
  document.getElementById("attendanceHistorySummary").textContent=
    `共 ${entries.length} 筆紀錄 · 請假 ${entries.filter(e=>e.status==="leave").length} 筆 · 缺席 ${entries.filter(e=>e.status==="absent").length} 筆`;
  list.innerHTML=entries.length?entries.map(e=>{
    const student=students.get(e.studentId);
    const idx=(data.attendance||[]).indexOf(e);
    const leaveType=String(e.leaveType||"");
    return `<div class="attendance-history-item">
      <div class="attendance-history-top">
        <strong>${escapeHtml(e.date)} · ${String(student.number).padStart(2,"0")} ${escapeHtml(student.name)}</strong>
        <span class="attendance-history-tag ${e.status}">${ATTENDANCE_LABELS[e.status]}</span>
      </div>
      <div class="attendance-history-fields">
        <label>假別
          <select ${e.status!=="leave"?"disabled":""} onchange="updateAttendanceHistory(${idx},'leaveType',this.value)">
            <option value="">${e.status==="leave"?"未註記":"不適用"}</option>
            ${ATTENDANCE_LEAVE_TYPES.map(t=>`<option value="${escapeAttr(t)}" ${leaveType===t?"selected":""}>${t}</option>`).join("")}
          </select>
        </label>
        <label>備註
          <input type="text" maxlength="200" value="${escapeAttr(e.note||"")}" placeholder="例如：上午請假、家長已通知" onchange="updateAttendanceHistory(${idx},'note',this.value)">
        </label>
      </div>
      <div class="attendance-history-updated">最後修改：${escapeHtml(formatAttendanceTimestamp(e.updatedAt))}</div>
    </div>`;
  }).join(""):'<div class="empty">此篩選條件下尚無請假或缺席紀錄。</div>';
}
function updateAttendanceHistory(index,field,value){
  const entry=(data.attendance||[])[index];
  if(!entry)return;
  let next;
  if(field==="leaveType"){
    if(entry.status!=="leave"||!["",...ATTENDANCE_LEAVE_TYPES].includes(value))return;
    next=value;
  }else if(field==="note"){
    next=String(value).trim().slice(0,200);
  }else return;
  if((entry[field]||"")===next)return;
  entry[field]=next;
  stampAttendanceEntry(entry);
  markAttendanceReviewChanged(entry.date);
  persistActiveClass();
  renderAttendanceHistory();
  renderAttendanceDayReview();
  renderAttendance();
  toast("出缺席紀錄已儲存");
}
function renderAttendance(){
  const input=document.getElementById("attendanceDate");
  const list=document.getElementById("attendanceList");
  if(!input||!list)return;
  if(!input.value)input.value=localDateString();
  const date=input.value;
  const students=[...data.students].sort((a,b)=>a.number-b.number);
  const check=attendanceCheckForDate(date);
  const actions=document.getElementById("attendanceCheckActions");
  if(actions)actions.innerHTML=check
    ? (check.needsReview
      ? `<span class="attendance-review-needed">● 已完成・有異動（待重新確認）</span><button type="button" class="primary" onclick="markAttendanceChecked()">重新確認點名</button><button type="button" class="secondary" onclick="undoAttendanceChecked()">取消完成標記</button>`
      : `<span class="attendance-checked">✓ 已完成點名 · ${escapeHtml(formatAttendanceTimestamp(check.checkedAt))}</span><button type="button" class="secondary" onclick="undoAttendanceChecked()">取消完成標記</button>`)
    : `<span class="muted">尚未完成點名</span><button type="button" class="primary" onclick="markAttendanceChecked()">完成當日點名</button>`;
  list.innerHTML=students.length?students.map(s=>{
    const attendanceEntry=(data.attendance||[]).find(a=>a.studentId===s.id&&a.date===date);
    const status=attendanceEntry?.status||"present";
    const leaveLabel=ATTENDANCE_LEAVE_TYPES.includes(attendanceEntry?.leaveType)
      ? attendanceEntry.leaveType : "未註記";
    return `<div class="attendance-student"><span>${String(s.number).padStart(2,"0")} ${escapeHtml(s.name)}</span><select class="attendance-status ${status}" aria-label="${escapeAttr(s.name)}出缺席狀態" onchange="setAttendance('${s.id}',this.value)">
      <option value="present" ${status==="present"?"selected":""}>出席</option>
      <option value="leave" ${status==="leave"?"selected":""}>請假</option>
      <option value="absent" ${status==="absent"?"selected":""}>缺席</option>
    </select>${status==="leave"?`<button type="button" class="secondary attendance-leave-edit" aria-label="編輯${escapeAttr(s.name)}假別，目前${escapeAttr(leaveLabel)}" title="點選修改假別與備註" onclick="openAttendanceLeaveType('${s.id}','${date}')">${escapeHtml(leaveLabel)}</button>`:""}</div>`;
  }).join(""):'<div class="empty">尚未建立學生名單。</div>';
}

// v2.84 — 全班作業提醒，僅顯示既有作業紀錄，不變更學生個別追蹤。
let reminderDisplayMode=false;
let studentViewMode="tracking";
// v2.87: 只在老師操作模式切換時捲動；避開頂端 sticky 導覽列，
// 並使用 Safari 支援的 auto 行為，不讓背景刷新造成畫面跳動。
function focusStudentViewStart(presentation=false){
  const section=document.getElementById("students");
  if(!section?.classList.contains("active"))return;
  const target=presentation?section.querySelector(".daily-reminder"):section;
  if(!target)return;
  requestAnimationFrame(()=>{
    const tabs=document.querySelector(".tabs");
    const navHeight=tabs && getComputedStyle(tabs).position==="sticky"
      ? tabs.getBoundingClientRect().height+16 : 16;
    const top=Math.max(0,target.getBoundingClientRect().top+window.scrollY-navHeight);
    window.scrollTo({top,behavior:"auto"});
  });
}
function setStudentView(mode){
  if(mode!=="tracking" && mode!=="reminder")return;
  if(studentViewMode===mode && !reminderDisplayMode)return;
  studentViewMode=mode;
  // 切回追蹤時先撤下全畫面展示，避免殘留捲動鎖定。
  if(mode==="tracking" && reminderDisplayMode)toggleReminderDisplay(true);
  syncStudentView();
  focusStudentViewStart();
}
function syncStudentView(){
  const page=document.getElementById("students");
  if(!page)return;
  const reminder=studentViewMode==="reminder";
  const title=document.getElementById("studentPageTitle");
  const description=document.getElementById("studentPageDescription");
  if(title)title.textContent=reminder?"今日作業提醒":"學生作業追蹤";
  if(description)description.textContent=reminder?"全班待處理作業優先清單，依日期由舊到新，同日缺交優先。":"查看個別學生的作業紀錄與出缺席資訊";
  page.classList.toggle("student-view-reminder",reminder);
  page.classList.toggle("student-view-tracking",!reminder);
  page.classList.toggle("reminder-presentation",reminder && reminderDisplayMode);
  const overlay=document.getElementById("reminderPresentationOverlay");
  overlay?.classList.toggle("hidden",!(reminder && reminderDisplayMode));
  document.body.classList.toggle("reminder-fullscreen-active",reminder && reminderDisplayMode);
  for(const [id,active] of [["studentTrackingTab",!reminder],["studentReminderTab",reminder]]){
    const btn=document.getElementById(id);
    if(btn){btn.classList.toggle("active",active);btn.setAttribute("aria-pressed",String(active));}
  }
  const btn=document.getElementById("reminderDisplayBtn");
  if(btn)btn.textContent=reminderDisplayMode?"結束展示":"展示模式";
}
function updateReminderSettings(){
  if(!data?.settings)return;
  const limit=document.getElementById("reminderLimit");
  data.settings.reminderLimit=Math.max(1,Math.min(6,Number(limit?.value)||3));
  data.settings.reminderHideClear=Boolean(document.getElementById("reminderHideClear")?.checked);
  data.settings.reminderShowStatus=Boolean(document.getElementById("reminderShowStatus")?.checked);
  persistActiveClass();
  renderDailyReminder();
}
function toggleReminderDisplay(forceOff=false){
  const entering=forceOff===true?false:!reminderDisplayMode;
  if(entering && (studentViewMode!=="reminder" || currentPage!=="students"))return;
  reminderDisplayMode=entering;
  if(entering){
    // 直接複製目前已渲染的唯讀提醒內容；不在展示時移動教師端元件。
    const source=document.getElementById("dailyReminderGrid");
    const grid=document.getElementById("reminderPresentationGrid");
    if(source&&grid)grid.innerHTML=source.innerHTML;
  }
  syncStudentView();
  if(entering){
    const overlay=document.getElementById("reminderPresentationOverlay");
    if(overlay)overlay.scrollTop=0;
  }else{
    // 回到教師設定畫面，不變更剛才的選項或學生資料。
    focusStudentViewStart(false);
  }
}
function renderDailyReminder(){
  if(!data || !Array.isArray(data.students) || !Array.isArray(data.assignments) || !Array.isArray(data.records))return;
  const root=document.getElementById("dailyReminderGrid");
  if(!root)return;
  const settings=data.settings||{};
  const limit=Math.max(1,Math.min(6,Number(settings.reminderLimit)||3));
  const hideClear=settings.reminderHideClear!==false;
  const showStatus=settings.reminderShowStatus!==false;
  const limitInput=document.getElementById("reminderLimit");if(limitInput)limitInput.value=String(limit);
  const hideInput=document.getElementById("reminderHideClear");if(hideInput)hideInput.checked=hideClear;
  const statusInput=document.getElementById("reminderShowStatus");if(statusInput)statusInput.checked=showStatus;
  const assignmentById=new Map(data.assignments.map(a=>[String(a.id),a]));
  const issuesByStudent=new Map();
  for(const r of data.records){
    if(r.status!=="missing" && r.status!=="correction")continue;
    const a=assignmentById.get(String(r.assignmentId));
    if(!a)continue;
    const key=String(r.studentId);
    if(!issuesByStudent.has(key))issuesByStudent.set(key,[]);
    issuesByStudent.get(key).push({a,r});
  }
  const all=[...data.students].sort((a,b)=>(Number(a.number)||0)-(Number(b.number)||0));
  const visible=hideClear?all.filter(s=>(issuesByStudent.get(String(s.id))||[]).length):all;
  const meta=document.getElementById("dailyReminderMeta");
  if(meta)meta.textContent=`共 ${all.length} 位學生 · ${visible.length} 位顯示 · 每人最多 ${limit} 項`;
  if(!visible.length){
    root.innerHTML='<div class="empty">目前沒有需要提醒的缺交或待訂正作業。</div>';
    if(reminderDisplayMode){const mirror=document.getElementById("reminderPresentationGrid");if(mirror)mirror.innerHTML=root.innerHTML;}
    return;
  }
  root.innerHTML=visible.map(s=>{
    const issues=(issuesByStudent.get(String(s.id))||[]).sort((x,y)=>{
      const dateCompare=String(x.a.date||"").localeCompare(String(y.a.date||""));
      if(dateCompare)return dateCompare;
      const statusCompare=(x.r.status==="missing"?0:1)-(y.r.status==="missing"?0:1);
      if(statusCompare)return statusCompare;
      return String(x.a.title||"").localeCompare(String(y.a.title||""),"zh-Hant");
    });
    return `<article class="daily-reminder-student">
      <div class="daily-reminder-student-head"><span class="daily-reminder-number">${String(s.number).padStart(2,"0")}</span><strong>${escapeHtml(s.name)}</strong>${issues.length>limit?`<span class="daily-reminder-more">另有 ${issues.length-limit} 項</span>`:""}</div>
      <div class="daily-reminder-items">${issues.length?issues.slice(0,limit).map(({a,r})=>`<div class="daily-reminder-item ${r.status}"><span class="daily-reminder-item-title">${escapeHtml(a.title||"未命名作業")}</span>${showStatus?`<span class="daily-reminder-status">${r.status==="missing"?"缺交":"待訂正"}</span>`:""}<span class="daily-reminder-date">${escapeHtml(formatDate(a.date||""))}</span></div>`).join(""):'<div class="daily-reminder-clear">✓ 目前無待處理作業</div>'}</div>
    </article>`;
  }).join("");
  if(reminderDisplayMode){
    const overlayGrid=document.getElementById("reminderPresentationGrid");
    if(overlayGrid)overlayGrid.innerHTML=root.innerHTML;
  }
}

function renderStudents(){
  syncStudentView();
  renderAttendance();
  renderDailyReminder();
  const q = document.getElementById("studentSearch").value.trim().toLowerCase();
  let students = [...data.students].sort((a,b)=>a.number-b.number);
  if(q){
    students = students.filter(s=>String(s.number).includes(q) || s.name.toLowerCase().includes(q));
  }
  const list = document.getElementById("studentList");
  if(!students.length){
    list.innerHTML = `<div class="empty">尚未建立學生名單，請到班級首頁的「班級資料管理」加入學生。</div>`;
    return;
  }
  list.innerHTML = students.map(s=>{
    const rs = data.records.filter(r=>r.studentId===s.id);
    const missing = rs.filter(r=>r.status==="missing").length;
    const correction = rs.filter(r=>r.status==="correction").length;
    return `
      <div class="student-card" data-student-id="${s.id}" onclick="openStudent('${s.id}')">
        <div class="num">${String(s.number).padStart(2,"0")}</div>
        <div class="item-title">${escapeHtml(s.name)}</div>
        <div class="assignment-summary">
          ${missing ? `<span class="badge missing">缺交 ${missing}</span>`:""}
          ${correction ? `<span class="badge correction">待訂正 ${correction}</span>`:""}
          ${(!missing && !correction) ? `<span class="badge clear">目前無待處理</span>`:""}
        </div>
      </div>
    `;
  }).join("");
}

function refreshStudentCardSummary(studentId){
  if(currentPage!=="students") return;
  const card=[...document.querySelectorAll(".student-card")].find(el=>el.dataset.studentId===studentId);
  renderDailyReminder();
  if(!card) return;
  const rs=data.records.filter(r=>r.studentId===studentId);
  const missing=rs.filter(r=>r.status==="missing").length;
  const correction=rs.filter(r=>r.status==="correction").length;
  const summary=card.querySelector(".assignment-summary");
  if(!summary) return;
  summary.innerHTML=`
    ${missing ? `<span class="badge missing">缺交 ${missing}</span>`:""}
    ${correction ? `<span class="badge correction">待訂正 ${correction}</span>`:""}
    ${(!missing && !correction) ? `<span class="badge clear">目前無待處理</span>`:""}
  `;
}

function renderSettingsRoster(){
  const text = [...data.students]
    .sort((a,b)=>a.number-b.number)
    .map(s=>`${s.number} ${s.name}`)
    .join("\n");
  const ta = document.getElementById("studentRosterInput");
  if(ta && document.activeElement !== ta) ta.value = text;
}


let assignmentStudentSortMode=localStorage.getItem("cmAssignmentStudentSort")==="group"?"group":"number";
function normalizeAssignmentGroups(){if(!Array.isArray(data.assignmentGroups))data.assignmentGroups=[];const valid=new Set(data.students.map(s=>s.id)),seen=new Set();data.assignmentGroups=data.assignmentGroups.map((g,i)=>({id:g.id||uid("ag"),name:g.name||`第 ${i+1} 組`,studentIds:(Array.isArray(g.studentIds)?g.studentIds:[]).filter(id=>valid.has(id)&&!seen.has(id)&&seen.add(id))}))}
function assignmentGroupForStudent(id){normalizeAssignmentGroups();return data.assignmentGroups.find(g=>g.studentIds.includes(id))}
function assignmentSortedStudents(){normalizeAssignmentGroups();if(assignmentStudentSortMode!=="group")return [...data.students].sort((a,b)=>a.number-b.number);const order=new Map();data.assignmentGroups.forEach((g,i)=>g.studentIds.forEach(id=>order.set(id,i)));return [...data.students].sort((a,b)=>(order.get(a.id)??999)-(order.get(b.id)??999)||a.number-b.number)}
function assignmentGroupHeadingHtml(s,i,list){if(assignmentStudentSortMode!=="group")return "";const g=assignmentGroupForStudent(s.id),p=i?assignmentGroupForStudent(list[i-1].id):null;if(i&&g?.id===p?.id)return "";if(i&&!g&&!p)return "";return `<div class="assignment-group-heading">${escapeHtml(g?.name||"未分組")}</div>`}
function setAssignmentStudentSort(mode,id){assignmentStudentSortMode=mode==="group"?"group":"number";localStorage.setItem("cmAssignmentStudentSort",assignmentStudentSortMode);openAssignment(id)}
function openAssignmentGroups(){normalizeAssignmentGroups();if(!data.assignmentGroups.length)data.assignmentGroups=[{id:uid("ag"),name:"第 1 組",studentIds:[]}];const opts=data.assignmentGroups.map((g,i)=>`<option value="${g.id}">${escapeHtml(g.name||`第 ${i+1} 組`)}</option>`).join("");const rows=[...data.students].sort((a,b)=>a.number-b.number).map(s=>{const cur=assignmentGroupForStudent(s.id)?.id||"";return `<div class="manual-group-row"><div class="manual-student">${String(s.number).padStart(2,"0")} ${escapeHtml(s.name)}</div><select data-assignment-group-student="${s.id}"><option value="">未分組</option>${opts.replace(`value="${cur}"`,`value="${cur}" selected`)}</select></div>`}).join("");showModal("作業小組設定",`<div class="modal-form"><div class="manual-group-top"><label><span>小組數量</span><input id="assignmentGroupCount" type="number" min="1" max="20" value="${data.assignmentGroups.length}"></label><button type="button" class="secondary" onclick="rebuildAssignmentGroups()">套用組數</button></div><div class="notice-box">作業小組獨立於課堂工具的小組積分。</div><div class="assignment-group-name-list">${data.assignmentGroups.map((g,i)=>`<label><span>第 ${i+1} 組名稱</span><input data-assignment-group-name="${g.id}" value="${escapeAttr(g.name)}"></label>`).join("")}</div><div class="manual-group-list">${rows}</div><div class="modal-actions"><button type="button" class="secondary" onclick="closeModal()">取消</button><button type="button" class="primary" onclick="saveAssignmentGroups()">儲存作業小組</button></div></div>`)}
function rebuildAssignmentGroups(){
  const n=Math.max(1,Math.min(20,Number(document.getElementById("assignmentGroupCount")?.value)||1));
  normalizeAssignmentGroups();
  document.querySelectorAll("[data-assignment-group-name]").forEach(x=>{
    const g=data.assignmentGroups.find(g=>g.id===x.dataset.assignmentGroupName);
    if(g)g.name=x.value.trim()||g.name;
  });
  const currentMembership=new Map();
  document.querySelectorAll("[data-assignment-group-student]").forEach(x=>currentMembership.set(x.dataset.assignmentGroupStudent,x.value));
  const old=[...data.assignmentGroups];
  data.assignmentGroups=Array.from({length:n},(_,i)=>old[i]||{id:uid("ag"),name:`第 ${i+1} 組`,studentIds:[]});
  const validGroups=new Set(data.assignmentGroups.map(g=>g.id));
  data.assignmentGroups.forEach(g=>g.studentIds=[]);
  currentMembership.forEach((groupId,studentId)=>{
    const g=data.assignmentGroups.find(g=>g.id===groupId);
    if(g&&validGroups.has(groupId))g.studentIds.push(studentId);
  });
  openAssignmentGroups();
}
function saveAssignmentGroups(){normalizeAssignmentGroups();data.assignmentGroups.forEach(g=>g.studentIds=[]);document.querySelectorAll("[data-assignment-group-name]").forEach(x=>{const g=data.assignmentGroups.find(g=>g.id===x.dataset.assignmentGroupName);if(g)g.name=x.value.trim()||g.name});document.querySelectorAll("[data-assignment-group-student]").forEach(x=>{const g=data.assignmentGroups.find(g=>g.id===x.value);if(g)g.studentIds.push(x.dataset.assignmentGroupStudent)});persistActiveClass();closeModal();renderDashboard();toast("作業小組已儲存")}

function openAssignment(id){
  const a=data.assignments.find(x=>x.id===id);if(!a)return;const students=assignmentSortedStudents();
  showModal(`${a.title}`,`<div class="assignment-modal-top"><div class="item-sub">${formatDate(a.date)}</div><div class="assignment-sort-switch"><button class="secondary ${assignmentStudentSortMode==="number"?"active":""}" onclick="setAssignmentStudentSort('number','${a.id}')">座號排序</button><button class="secondary ${assignmentStudentSortMode==="group"?"active":""}" onclick="setAssignmentStudentSort('group','${a.id}')">作業小組排序</button></div></div><div class="tracker-grid assignment-tracker-grid">${students.map((s,i)=>{const r=ensureRecord(a.id,s.id);return `${assignmentGroupHeadingHtml(s,i,students)}<div class="tracker-tile"><div class="tracker-tile-head"><span class="student-no">${String(s.number).padStart(2,"0")}</span><span class="student-name">${escapeHtml(s.name)}</span></div><select class="status-select ${r.status}" onchange="setStatus('${a.id}','${s.id}',this)">${STATUS_ORDER.map(st=>`<option value="${st}" ${r.status===st?"selected":""}>${STATUS_LABEL[st]}</option>`).join("")}</select><input class="note-input" placeholder="備註" value="${escapeAttr(r.note||"")}" onchange="updateNote('${a.id}','${s.id}',this.value)" /></div>`}).join("")}</div><div class="modal-actions"><button class="secondary" onclick="deleteAssignment('${a.id}')">刪除作業</button><button class="primary" onclick="closeAssignmentModal()">完成</button></div>`);persistActiveClass()
}

function closeAssignmentModal(){
  const studentId=assignmentReturnStudentId;
  assignmentReturnStudentId=null;
  assignmentModalOpenFromStudent=false;
  if(studentId && currentPage==="students" && data.students.some(s=>s.id===studentId)){
    openStudent(studentId);
    return;
  }
  closeModal();
}

function setStatus(assignmentId, studentId, select){
  const r = ensureRecord(assignmentId, studentId);
  r.status = select.value;
  syncAutoLeaveNote(r,false);
  delete r.autoLeaveDate; // A manual change must not be undone by attendance edits.
  delete r.autoOverdue;
  persistActiveClass();
  // v2.84: 更新提醒卡片而不重繪作業視窗，避免中斷教師操作。
  renderDailyReminder();
  select.className = `status-select ${r.status}`;
  // 從學生區進入作業時，不重繪學生頁／關閉目前作業視窗；回到學生後再更新統計。
  if(currentPage==="students" && assignmentModalOpenFromStudent && assignmentReturnStudentId){
    refreshStudentCardSummary(studentId);
  }else{
    renderPage(currentPage);
  }
  if(r.status === "completed"){
    maybeArchiveCompletedAssignment(assignmentId);
  }
}

function maybeArchiveCompletedAssignment(assignmentId){
  const a = data.assignments.find(x=>x.id===assignmentId);
  if(!a || a.dashboardArchived || !data.students.length) return;
  const {percent} = assignmentProgress(assignmentId);
  if(percent !== 100) return;
  const shouldArchive = confirm(`「${a.title}」完成率已達 100%！\n\n是否從總覽的待處理作業清單移除？\n（作業與學生歷史紀錄仍會保留）`);
  if(shouldArchive){
    a.dashboardArchived = true;
    persistActiveClass();
    if(!(currentPage==="students" && assignmentModalOpenFromStudent && assignmentReturnStudentId))renderPage(currentPage);
    toast("作業已完成，已從總覽移除 🎉");
  }
}

function updateNote(assignmentId, studentId, note){
  const r = ensureRecord(assignmentId, studentId);
  r.note = note.trim();
  // 老師自行編輯備註後，後續自動規則不應刪除老師的文字。
  delete r.autoLeaveNote;
  persistActiveClass();
}

function studentIssueDetailsHtml(history,studentId){
  const groups=[
    {status:"correction",label:"待訂正",items:history.filter(x=>x.r.status==="correction")},
    {status:"missing",label:"缺交",items:history.filter(x=>x.r.status==="missing")}
  ].filter(g=>g.items.length);
  if(!groups.length) return `<div class="student-issue-clear">目前沒有待訂正或缺交的作業。</div>`;
  return `<div class="student-issue-details">${groups.map(g=>`
    <section class="student-issue-group ${g.status}">
      <div class="student-issue-heading"><span>${g.label}</span><b>${g.items.length} 項</b></div>
      <div class="student-issue-list">
        ${g.items.map(x=>`
          <button type="button" class="student-issue-item" onclick="assignmentReturnStudentId='${studentId}';assignmentModalOpenFromStudent=true;openAssignment('${x.a.id}')">
            <span class="student-issue-title">${escapeHtml(x.a.title)}</span>
            <span class="student-issue-date">${formatDate(x.a.date)}</span>
          </button>`).join("")}
      </div>
    </section>`).join("")}</div>`;
}


function gradeValues(item){
  return data.students.map(s=>{
    const raw=item.scores?.[s.id];
    if(raw===null||raw===undefined||raw==="")return null;
    const n=Number(raw);return Number.isFinite(n)?n:null;
  }).filter(v=>v!==null);
}
function gradeStats(item){
  const values=gradeValues(item);
  if(!values.length)return {count:0,avg:null,max:null,min:null};
  return {count:values.length,avg:values.reduce((a,b)=>a+b,0)/values.length,max:Math.max(...values),min:Math.min(...values)};
}
function formatGradeNumber(n){
  if(n===null||n===undefined||!Number.isFinite(Number(n)))return "—";
  return Number.isInteger(Number(n))?String(Number(n)):Number(n).toFixed(1).replace(/\.0$/,"");
}
// v2.100 — 離線 Excel（XLSX）匯出，不依賴 CDN 或第三方套件；純讀取，不更動班級資料。
function openGradeExcelExport(){
  const subject = gradeSubjectFilter==="all"?"全部科目":gradeSubjectName(gradeSubjectFilter);
  const selectedTerm=gradeTermsEnabled()&&gradebookView==="overview"?gradeOverviewTerm:"all";
  const term=selectedTerm==="all"?"全部區段":GRADE_TERM_LABELS[selectedTerm];
  showModal("匯出成績 Excel",`<div class="grade-excel-export">
    <p>可下載真正的 <strong>.xlsx Excel 活頁簿</strong>。匯出只讀取目前班級資料，不會修改學生分數，也不會覆蓋 JSON 備份。</p>
    <div class="grade-excel-choice">
      <strong>完整班級成績</strong>
      <small>所有科目與評量。啟用期中／期末時，另含期中、期末工作表；並附評量項目及逐筆原始成績。</small>
      <button type="button" class="primary" onclick="exportGradeExcel('all')">下載完整 Excel</button>
    </div>
    <div class="grade-excel-choice">
      <strong>目前畫面範圍</strong>
      <small>目前科目：${escapeHtml(subject)}；區段：${escapeHtml(term)}。只匯出這個範圍，方便列印或交付。</small>
      <button type="button" class="secondary" onclick="exportGradeExcel('current')">下載目前畫面 Excel</button>
    </div>
    <p class="muted">各項評量以原始分數呈現，平均欄以「已登記分數轉成百分制後等權平均」計算；未登記分數保留空白，不當成 0 分。</p>
  </div>`);
}
function gradeExcelXmlText(value){
  return String(value??"").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g,"")
    .replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&apos;");
}
function gradeExcelColumn(index){
  let n=index+1,result="";
  while(n>0){n--;result=String.fromCharCode(65+n%26)+result;n=Math.floor(n/26)}
  return result;
}
function gradeExcelNumber(raw){
  if(raw===null||raw===undefined||raw==="")return null;
  const n=Number(raw);return Number.isFinite(n)?n:null;
}
function gradeExcelCell(value,col,row,style=0){
  if(value===null||value===undefined||value==="")return "";
  const ref=`${gradeExcelColumn(col)}${row}`,s=` s="${style}"`;
  if(typeof value==="object"&&value.formula){
    const cached=gradeExcelNumber(value.cached);
    return `<c r="${ref}"${s}${cached===null?' t="str"':''}><f>${gradeExcelXmlText(value.formula)}</f><v>${cached===null?"":cached}</v></c>`;
  }
  if(typeof value==="number"&&Number.isFinite(value))return `<c r="${ref}"${s}><v>${value}</v></c>`;
  const str=String(value);
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${gradeExcelXmlText(str)}</t></is></c>`;
}
// v2.103: one source for the filter range, used by the sheet's <autoFilter> and by the workbook's
// hidden _xlnm._FilterDatabase name (Excel and LibreOffice both write that name for an autofilter;
// LibreOffice ignores <autoFilter> without it).
function gradeExcelFilterRef(sheet,absolute=false){
  const last=gradeExcelColumn(Math.max(2,(sheet.headers||[]).length)-1),end=Math.max(4,(sheet.rows||[]).length+4);
  return absolute?`$A$4:$${last}$${end}`:`A4:${last}${end}`;
}
function gradeExcelFilterDefinedName(sheet,index){
  const quoted=`'${String(sheet.name).replace(/'/g,"''")}'`;
  return `<definedName name="_xlnm._FilterDatabase" localSheetId="${index}" hidden="1">${gradeExcelXmlText(`${quoted}!${gradeExcelFilterRef(sheet,true)}`)}</definedName>`;
}
// v2.103: CT_Worksheet children must follow the schema sequence
// (… sheetData → autoFilter → mergeCells → pageMargins …); v2.102 and earlier wrote mergeCells
// before autoFilter, which Microsoft Excel reports as "部分內容有問題" and offers to repair.
function gradeExcelSheetXml(sheet){
  const headers=sheet.headers||[],rows=sheet.rows||[],count=Math.max(2,headers.length),last=gradeExcelColumn(count-1);
  const renderRow=(values,rowIndex,style=0)=>`<row r="${rowIndex}"${rowIndex===1?' ht="28" customHeight="1"':rowIndex===4?' ht="38" customHeight="1"':''}>${values.map((v,i)=>gradeExcelCell(v,i,rowIndex,rowIndex===1?1:rowIndex===2?4:rowIndex===4?2:i===count-1&&sheet.avgCol?3:style)).join("")}</row>`;
  const rowXml= [renderRow([sheet.title],1),renderRow([sheet.subtitle],2),renderRow([],3),renderRow(headers,4),
    ...rows.map((r,i)=>renderRow(r,i+5))].join("");
  const columns=Array.from({length:count},(_,i)=>`<col min="${i+1}" max="${i+1}" width="${i===0?11:i===1?21:i===count-1&&sheet.avgCol?16:23}" customWidth="1"/>`).join("");
  const pane=sheet.avgCol?'xSplit="2" ySplit="4" topLeftCell="C5" activePane="bottomRight"':'ySplit="4" topLeftCell="A5" activePane="bottomLeft"';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ${pane} state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="21"/><cols>${columns}</cols><sheetData>${rowXml}</sheetData><autoFilter ref="${gradeExcelFilterRef(sheet)}"/><mergeCells count="2"><mergeCell ref="A1:${last}1"/><mergeCell ref="A2:${last}2"/></mergeCells><pageMargins left="0.35" right="0.35" top="0.5" bottom="0.5" header="0.2" footer="0.2"/></worksheet>`;
}
function gradeExcelStylesXml(){
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
    <fonts count="3"><font><sz val="11"/><name val="Microsoft JhengHei"/></font><font><b/><sz val="16"/><color rgb="FFFFFFFF"/><name val="Microsoft JhengHei"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Microsoft JhengHei"/></font></fonts>
    <fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF363F77"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF6C63D8"/><bgColor indexed="64"/></patternFill></fill></fills>
    <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
    <cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center"/></xf></cellXfs>
    <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
}
function gradeExcelZip(entries){
  // ZIP method 0 (STORE) is supported by Excel and iPadOS; avoids unavailable compression libraries.
  const enc=new TextEncoder();
  const crcTable=new Uint32Array(256);
  for(let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=(c&1)?(0xEDB88320^(c>>>1)):(c>>>1);crcTable[n]=c>>>0}
  const crc32=bytes=>{let crc=0xFFFFFFFF;for(const b of bytes)crc=crcTable[(crc^b)&255]^(crc>>>8);return (crc^0xFFFFFFFF)>>>0};
  const local=[],central=[];let offset=0;
  for(const [name,text] of entries){
    const fileName=enc.encode(name),bytes=enc.encode(text),crc=crc32(bytes);
    const head=new Uint8Array(30+fileName.length);let v=new DataView(head.buffer);
    v.setUint32(0,0x04034b50,true);v.setUint16(4,20,true);v.setUint16(6,0x0800,true);v.setUint16(8,0,true);
    v.setUint32(14,crc,true);v.setUint32(18,bytes.length,true);v.setUint32(22,bytes.length,true);v.setUint16(26,fileName.length,true);head.set(fileName,30);
    local.push(head,bytes);
    const ch=new Uint8Array(46+fileName.length);v=new DataView(ch.buffer);
    v.setUint32(0,0x02014b50,true);v.setUint16(4,20,true);v.setUint16(6,20,true);v.setUint16(8,0x0800,true);
    v.setUint32(16,crc,true);v.setUint32(20,bytes.length,true);v.setUint32(24,bytes.length,true);
    v.setUint16(28,fileName.length,true);v.setUint32(42,offset,true);ch.set(fileName,46);
    central.push(ch);offset+=head.length+bytes.length;
  }
  const total=central.reduce((n,b)=>n+b.length,0),end=new Uint8Array(22),dv=new DataView(end.buffer);
  dv.setUint32(0,0x06054b50,true);dv.setUint16(8,entries.length,true);dv.setUint16(10,entries.length,true);
  dv.setUint32(12,total,true);dv.setUint32(16,offset,true);
  return new Blob([...local,...central,end],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});
}
function gradeExcelWorkbook(sheets){
  const entries=[
    ["[Content_Types].xml",`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_,i)=>`<Override PartName="/xl/worksheets/sheet${i+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`],
    ["_rels/.rels",`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml",`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>${sheets.map((s,i)=>`<sheet name="${gradeExcelXmlText(s.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join("")}</sheets><definedNames>${sheets.map(gradeExcelFilterDefinedName).join("")}</definedNames><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`],
    ["xl/_rels/workbook.xml.rels",`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_,i)=>`<Relationship Id="rId${i+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    ["xl/styles.xml",gradeExcelStylesXml()],
    ...sheets.map((s,i)=>[`xl/worksheets/sheet${i+1}.xml`,gradeExcelSheetXml(s)])
  ];
  return gradeExcelZip(entries);
}
function gradeExcelSortItems(items){
  return [...items].sort((a,b)=>{
    const at=Date.parse(a.createdAt||a.date||"")||0,bt=Date.parse(b.createdAt||b.date||"")||0;
    return at-bt||(a.date||"").localeCompare(b.date||"")||String(a.id||"").localeCompare(String(b.id||""));
  });
}
function gradeExcelOverviewSheet(name,items,students,scopeLabel){
  const assessment=gradeExcelSortItems(items),headers=["座號","姓名",...assessment.map(i=>`${gradeSubjectName(i.subjectId||"")}｜${i.title}（滿分 ${formatGradeNumber(i.maxScore)}）`),"平均（百分制）"];
  if(headers.length>16384)throw new Error("評量項目超過 Excel 欄數上限，請先依科目分批匯出。");
  const rows=students.map((s,idx)=>{
    const entries=assessment.map(i=>gradeExcelNumber(i.scores?.[s.id]));
    const valid=[];
    assessment.forEach((i,j)=>{const max=Number(i.maxScore);if(Number.isFinite(max)&&max>0){const cell=gradeExcelColumn(j+2)+(idx+5);valid.push({cell,max})}});
    const terms=valid.map(x=>`IF(ISNUMBER(${x.cell}),${x.cell}/${x.max}*100,0)`);
    const counts=valid.map(x=>`IF(ISNUMBER(${x.cell}),1,0)`);
    const formula=terms.length?`IF((${counts.join("+")})=0,"",ROUND((${terms.join("+")})/(${counts.join("+")}),1))`:null;
    const cached=gradeStudentAverage(s.id,assessment);
    return [(gradeExcelNumber(s.number)??String(s.number??"")),String(s.name||""),...entries,formula?{formula,cached:cached===null?null:Math.round(cached*10)/10}:null];
  });
  return {name,title:`${data.class.name||"班級"}｜${name}`,subtitle:`${scopeLabel} · ${assessment.length} 項評量 · 平均以已登記成績換算百分制後等權計算（空白不計）`,headers,rows,avgCol:true};
}
function gradeExcelBuildSheets(mode){
  const allItems=Array.isArray(data.gradeItems)?data.gradeItems:[],students=[...(data.students||[])].sort((a,b)=>(Number(a.number)||0)-(Number(b.number)||0));
  const subjectId=mode==="current"?gradeSubjectFilter:"all";
  const inSubject=allItems.filter(i=>subjectId==="all"||(i.subjectId||"")===subjectId);
  const term=mode==="current"&&gradeTermsEnabled()&&gradebookView==="overview"?gradeOverviewTerm:"all";
  const items=inSubject.filter(i=>term==="all"||gradeTermOf(i)===term);
  const subjectLabel=subjectId==="all"?"全部科目":gradeSubjectName(subjectId);
  const sheets=[gradeExcelOverviewSheet(mode==="current"?"目前畫面":"全部成績",items,students,`${subjectLabel} · ${term==="all"?"全部區段":GRADE_TERM_LABELS[term]}`)];
  if(mode==="all"&&gradeTermsEnabled()){
    sheets.push(gradeExcelOverviewSheet("期中成績",inSubject.filter(i=>gradeTermOf(i)==="midterm"),students,"期中 · 全部科目"));
    sheets.push(gradeExcelOverviewSheet("期末成績",inSubject.filter(i=>gradeTermOf(i)==="final"),students,"期末 · 全部科目"));
  }
  const sorted=gradeExcelSortItems(items);
  sheets.push({name:"評量項目",title:`${data.class.name||"班級"}｜評量項目`,subtitle:"每項評量僅有一個期中／期末歸屬；停用區段仍保留原設定",headers:["科目","評量名稱","日期","滿分","區段歸屬","已登記人數","平均原始分數"],rows:sorted.map(i=>{
    const stats=gradeStats(i);
    return [gradeSubjectName(i.subjectId||""),i.title,i.date||"",gradeExcelNumber(i.maxScore),GRADE_TERM_LABELS[gradeTermOf(i)],stats.count,stats.avg===null?null:Math.round(stats.avg*10)/10];
  })});
  const raw=[];
  for(const s of students)for(const i of sorted){
    const score=gradeExcelNumber(i.scores?.[s.id]),max=Number(i.maxScore);
    raw.push([(gradeExcelNumber(s.number)??String(s.number??"")),s.name,gradeSubjectName(i.subjectId||""),i.title,i.date||"",Number.isFinite(max)?max:null,score,score!==null&&max>0?Math.round(score/max*1000)/10:null,GRADE_TERM_LABELS[gradeTermOf(i)]]);
  }
  sheets.push({name:"逐筆分數",title:`${data.class.name||"班級"}｜逐筆成績紀錄`,subtitle:"每位學生 × 每項評量；未登記保留空白，便於 Excel 篩選及樞紐分析",headers:["座號","姓名","科目","評量名稱","日期","滿分","分數","換算百分制","區段歸屬"],rows:raw});
  return sheets;
}
// v2.103: Excel rejects (and offers to "repair") any formula longer than 8,192 characters.
// The average formula grows with the number of assessments, the length of each max score and the
// student's row number, so every formula is measured as it will be written; nothing is truncated,
// dropped or replaced by a fixed value — the export stops instead.
const GRADE_EXCEL_FORMULA_LIMIT=8192;
function gradeExcelLongestFormula(sheets){
  let longest=null;
  sheets.forEach(sheet=>(sheet.rows||[]).forEach((row,r)=>row.forEach((value,c)=>{
    if(!value||typeof value!=="object"||typeof value.formula!=="string")return;
    const length=value.formula.length;
    if(!longest||length>longest.length)longest={length,sheet:sheet.name,cell:`${gradeExcelColumn(c)}${r+5}`,label:`${row[0]??""} ${row[1]??""}`.trim()};
  })));
  return longest;
}
function gradeExcelFormulaLimitMessage(longest,mode){
  return `無法匯出 Excel：「${longest.sheet}」工作表 ${longest.cell}（${longest.label}）的平均公式有 ${longest.length.toLocaleString("en-US")} 字元，超過 Excel 單一公式 ${GRADE_EXCEL_FORMULA_LIMIT.toLocaleString("en-US")} 字元的上限。為避免 Excel 開啟時出現修復提示，本次沒有下載任何檔案，班級資料也沒有變更。\n\n請在成績頁改用「科目」篩選，或在成績總覽切換「期中／期末」區段縮小範圍，再按「下載目前畫面 Excel」分批匯出。${mode==="current"?"\n\n目前畫面的範圍仍然太大，請再縮小範圍。":""}`;
}
function exportGradeExcel(mode="all"){
  try{
    if(!activeClassId)throw new Error("請先進入班級再匯出成績。");
    const sheets=gradeExcelBuildSheets(mode);
    const longest=gradeExcelLongestFormula(sheets);
    if(longest&&longest.length>GRADE_EXCEL_FORMULA_LIMIT){alert(gradeExcelFormulaLimitMessage(longest,mode));return;}
    const blob=gradeExcelWorkbook(sheets);
    const filename=`${String(data.class.name||"班級").replace(/[\\/:*?"<>|\u0000-\u001f]/g,"_").slice(0,40)}_成績_${mode==="current"?"目前畫面_":""}${localDateString()}.xlsx`;
    const url=URL.createObjectURL(blob),a=document.createElement("a");
    a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
    closeModal();toast("Excel 檔案已產生，請確認下載項目");
  }catch(error){console.error("Excel 匯出失敗",error);alert(`Excel 匯出失敗：${error.message||error}`)}
}

let gradebookView="overview";
let gradeSubjectFilter="all";
// 成績區段只改變總覽的檢視範圍，不改動學生原始成績。
let gradeOverviewTerm="all";
const GRADE_TERM_LABELS={"":"未分配",midterm:"期中",final:"期末"};
function gradeTermOf(item){return item?.gradeTerm==="midterm"||item?.gradeTerm==="final"?item.gradeTerm:""}
function gradeTermsEnabled(){return data.settings?.gradeTermsEnabled===true}
function gradeTermBadge(item){const term=gradeTermOf(item);return gradeTermsEnabled()?`<span class="grade-term-badge ${term||"unassigned"}">${GRADE_TERM_LABELS[term]}</span>`:""}
function changeGradeOverviewTerm(term){
  if(!["all","midterm","final"].includes(term))return;
  gradeOverviewTerm=term;
  renderGradebook();
}
function gradeSubjectName(id){return data.subjects?.find(s=>s.id===id)?.name||"未分類"}
function gradeFilteredItems(){
  const all=[...(data.gradeItems||[])].sort((a,b)=>(b.date||"").localeCompare(a.date||"")||(b.createdAt||"").localeCompare(a.createdAt||""));
  return gradeSubjectFilter==="all"?all:all.filter(g=>(g.subjectId||"")===gradeSubjectFilter);
}
function gradeStudentAverage(studentId,items){
  const vals=items.map(i=>{const v=i.scores?.[studentId];if(v===null||v===undefined||v==="")return null;const n=Number(v),max=Number(i.maxScore);return Number.isFinite(n)&&max>0?n/max*100:null}).filter(v=>v!==null);
  return vals.length?vals.reduce((a,b)=>a+b,0)/vals.length:null;
}
function renderGradebook(){
  const list=document.getElementById("gradebookList"),summary=document.getElementById("gradebookSummary"),overview=document.getElementById("gradebookOverview"),filter=document.getElementById("gradeSubjectFilter");
  if(!list||!summary||!overview||!filter)return;
  if(!Array.isArray(data.gradeItems))data.gradeItems=[];if(!Array.isArray(data.subjects))data.subjects=[];
  filter.innerHTML=`<option value="all">全部科目</option>${data.subjects.map(s=>`<option value="${escapeAttr(s.id)}">${escapeHtml(s.name)}</option>`).join("")}<option value="">未分類</option>`;
  if(!["all","",...data.subjects.map(s=>s.id)].includes(gradeSubjectFilter))gradeSubjectFilter="all";
  filter.value=gradeSubjectFilter;
  document.querySelectorAll("[data-grade-view]").forEach(b=>b.classList.toggle("active",b.dataset.gradeView===gradebookView));
  const allItems=gradeFilteredItems();
  const isOverview=gradebookView==="overview";
  const enabled=gradeTermsEnabled();
  const selectedTerm=enabled?gradeOverviewTerm:"all";
  // 成績登記仍完整列出項目；僅總覽受到期中／期末篩選影響。
  const items=isOverview&&selectedTerm!=="all"
    ?allItems.filter(item=>gradeTermOf(item)===selectedTerm)
    :allItems;
  const termTabs=document.getElementById("gradeOverviewTermTabs");
  const termHint=document.getElementById("gradeOverviewTermHint");
  if(termTabs){
    termTabs.hidden=!(enabled&&isOverview);
    termTabs.querySelectorAll("[data-grade-term-view]").forEach(btn=>{
      const active=btn.dataset.gradeTermView===selectedTerm;
      btn.classList.toggle("active",active);btn.setAttribute("aria-pressed",String(active));
    });
  }
  if(termHint){
    termHint.hidden=!(enabled&&isOverview);
    termHint.textContent=selectedTerm==="all"
      ?"完整總覽：所有項目各顯示一次。未分配的項目不會計入期中或期末。"
      :`${GRADE_TERM_LABELS[selectedTerm]}總覽：只統計指定給「${GRADE_TERM_LABELS[selectedTerm]}」的評量項目，與另一區段不重複。`;
  }
  summary.classList.add("register-only");
  summary.innerHTML=`<article class="grade-summary-card"><span>${isOverview&&selectedTerm!=="all"?GRADE_TERM_LABELS[selectedTerm]+"項目":"成績項目"}</span><strong>${items.length}</strong><small>${gradeSubjectFilter==="all"?"全部科目":escapeHtml(gradeSubjectName(gradeSubjectFilter))}</small></article>`;
  overview.hidden=!isOverview;list.hidden=isOverview;
  if(isOverview){
    list.innerHTML="";
    renderGradeOverview(items);
  }else{
    overview.innerHTML="";
    renderGradeRegister(items);
  }
}
function renderGradeRegister(items){
  const list=document.getElementById("gradebookList");
  list.innerHTML=items.length?items.map(item=>{const st=gradeStats(item),total=data.students.length;return `<div class="item-card grade-item-card clickable" onclick="openGradeItem('${item.id}')">
    <div class="item-main"><div class="item-title"><span class="grade-subject-badge">${escapeHtml(gradeSubjectName(item.subjectId||""))}</span>${escapeHtml(item.title)} ${gradeTermBadge(item)}</div>
      <div class="item-sub">${formatDate(item.date)}｜滿分 ${formatGradeNumber(item.maxScore)}｜已登記 ${st.count} / ${total}</div></div>
    <div class="grade-item-stats"><span>平均 <b>${formatGradeNumber(st.avg)}</b></span><span>最高 <b>${formatGradeNumber(st.max)}</b></span><span>最低 <b>${formatGradeNumber(st.min)}</b></span>${gradeBandButtonHtml(item,"register")}</div>
  </div>`}).join(""):`<div class="empty">這個科目目前沒有成績項目。</div>`;
}
function renderGradeOverview(items){
  const box=document.getElementById("gradebookOverview"),students=[...data.students].sort((a,b)=>a.number-b.number);
  // 總覽依建立時間由左到右：較早建立的項目在左，較晚建立的項目在右。
  items=[...items].sort((a,b)=>{
    const at=Date.parse(a.createdAt||a.date||"")||0,bt=Date.parse(b.createdAt||b.date||"")||0;
    return at-bt||(a.date||"").localeCompare(b.date||"")||String(a.id||"").localeCompare(String(b.id||""));
  });
  if(!items.length){
    const selection=gradeTermsEnabled()&&gradeOverviewTerm!=="all"?GRADE_TERM_LABELS[gradeOverviewTerm]:"此科目";
    box.innerHTML=`<div class="empty">${selection}目前沒有可顯示的成績項目。${gradeTermsEnabled()?"可在「期中／期末設定」指定評量項目。":""}</div>`;return;
  }
  box.innerHTML=`<div class="grade-overview-scroll"><table class="grade-overview-table"><thead><tr><th class="grade-sticky-name">座號／姓名</th>${items.map(i=>`<th><span>${escapeHtml(i.title)}</span><small>${escapeHtml(gradeSubjectName(i.subjectId||""))}<br>${formatGradeNumber(i.maxScore)} 分</small>${gradeBandButtonHtml(i,"overview")}</th>`).join("")}<th>平均<small>百分制</small></th></tr></thead>
    <tbody>${students.map(s=>`<tr><th class="grade-sticky-name">${String(s.number).padStart(2,"0")} ${escapeHtml(s.name)}</th>${items.map(i=>{const v=i.scores?.[s.id];return `<td>${v===null||v===undefined||v===""?"—":formatGradeNumber(v)}</td>`}).join("")}<td class="grade-average-cell">${formatGradeNumber(gradeStudentAverage(s.id,items))}</td></tr>`).join("")}</tbody></table></div>`;
}
// v2.102 — 個別評量成績級距（唯讀）。
// 只讀取 data.gradeItems / data.students 計算顯示用的統計：不呼叫 saveData()/persistStoreSafely()，
// 不改寫原始分數、不更新修訂號，也不觸發資料遷移。
const GRADE_BANDS=[
  {key:"b90",label:"90分以上",min:90},
  {key:"b80",label:"80分至未滿90分",min:80},
  {key:"b70",label:"70分至未滿80分",min:70},
  {key:"b60",label:"60分至未滿70分",min:60},
  {key:"b0",label:"未滿60分",min:-Infinity}
];
const GRADE_NUMERIC_TEXT=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
// 將原始值解析為 {kind:"empty"|"valid"|"invalid", value, reason}。不四捨五入、不把異常值當 0。
function parseGradeRawValue(raw){
  if(raw===null||raw===undefined)return {kind:"empty"};
  if(typeof raw==="string"){
    const text=raw.trim();
    if(text==="")return {kind:"empty"};
    if(!GRADE_NUMERIC_TEXT.test(text))return {kind:"invalid",reason:"nonNumeric"};
    const n=Number(text);
    if(!Number.isFinite(n))return {kind:"invalid",reason:"nonFinite"};
    if(n<0||/^-/.test(text)&&gradeDecimalOf(text).digits>0n)return {kind:"invalid",reason:"negative"};
    // 數字字串以原字串的十進位值判斷級距（不先經 Number() 捨入）。
    return {kind:"valid",value:n,text};
  }
  if(typeof raw!=="number")return {kind:"invalid",reason:"wrongType"};
  if(!Number.isFinite(raw))return {kind:"invalid",reason:"nonFinite"};
  if(raw<0)return {kind:"invalid",reason:"negative"};
  return {kind:"valid",value:raw,text:String(raw)};
}
// 滿分：缺漏、非數字、非有限值或 ≤0 都不能換算（不默認為 100）。數字字串與既有程式的 Number(maxScore) 相容。
function parseGradeMaxScore(raw){
  if(raw===null||raw===undefined||(typeof raw==="string"&&raw.trim()===""))return {valid:false,reason:"缺漏"};
  let n=raw,text=null;
  if(typeof raw==="string"){text=raw.trim();if(!GRADE_NUMERIC_TEXT.test(text))return {valid:false,reason:"不是數字"};n=Number(text);}
  if(typeof n!=="number")return {valid:false,reason:"不是數字"};
  if(!Number.isFinite(n))return {valid:false,reason:"不是有限數值"};
  if(text===null)text=String(n);
  const d=gradeDecimalOf(text);
  // 同時要求 Number 值 > 0，與平均、Excel 等既有程式的 Number(maxScore)>0 一致（例如 "1e-999999" 在 JS 中為 0）。
  if(d.digits===0n||d.negative||!(n>0))return {valid:false,reason:"小於或等於 0"};
  return {valid:true,value:n,text};
}
// 以「原始分數 ÷ 滿分 × 100」判斷級距，不先四捨五入，也不使用浮點容差。
// 分數與滿分都取「資料中記錄的十進位數值」：字串取原字串；數字取 JS 最短往返表示 String(n)，
// 這正是 JSON.stringify 存進 localStorage 的文字（例如 89.99999999999999、1e+308、0.7）。
// 再以 BigInt 精確比較「分數×100 ≥ 門檻×滿分」：先比十進位量級，量級相同才對齊次方，
// 所以不會因乘法溢位（1e308）或極小值而誤判，也不會把真實低於門檻的差距當成相等。
// 不直接比較二進位精確值，是因為 0.7、2.8 等十進位輸入的二進位值略小於本身，會被誤降一級。
function gradeDecimalOf(value){
  const text=typeof value==="number"?String(value):String(value).trim();
  const m=/^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if(!m||(m[2]===""&&(m[3]===undefined||m[3]==="")))return {negative:false,digits:0n,exp:0,valid:false};
  const frac=m[3]||"";
  const digits=BigInt((m[2]+frac).replace(/^0+(?=\d)/,"")||"0");
  return {negative:m[1]==="-",digits,exp:Number(m[4]||0)-frac.length,valid:true};
}
// a、b 為非負十進位 {digits, exp}；回傳 -1、0、1。
function gradeDecimalCompare(a,b){
  if(a.digits===0n||b.digits===0n)return a.digits===b.digits?0:(a.digits===0n?-1:1);
  const magA=a.digits.toString().length+a.exp,magB=b.digits.toString().length+b.exp;
  if(magA!==magB)return magA>magB?1:-1;
  // 量級相同時，兩邊次方差不超過兩數的位數差，對齊所需的 10 的次方很小。
  let da=a.digits,db=b.digits;
  if(a.exp>b.exp)da*=10n**BigInt(a.exp-b.exp);else if(b.exp>a.exp)db*=10n**BigInt(b.exp-a.exp);
  return da===db?0:(da>db?1:-1);
}
function gradeDecimalTimes(d,k){return {digits:d.digits*BigInt(k),exp:d.exp};}
function gradeBandIndex(score,max){
  const s=gradeDecimalOf(score),m=gradeDecimalOf(max);
  const lhs=gradeDecimalTimes(s,100);
  for(let i=0;i<GRADE_BANDS.length-1;i++){
    if(gradeDecimalCompare(lhs,gradeDecimalTimes(m,GRADE_BANDS[i].min))>=0)return i;
  }
  return GRADE_BANDS.length-1;
}
const GRADE_INVALID_REASON_LABELS={maxScore:"滿分無效，無法換算",negative:"負分",nonNumeric:"非數字內容",nonFinite:"非有限數值",wrongType:"資料型別不符（布林值、物件等）"};
function computeGradeBandSummary(item,students){
  const roster=Array.isArray(students)?students:[];
  const scores=item&&item.scores&&typeof item.scores==="object"?item.scores:{};
  const max=parseGradeMaxScore(item?.maxScore);
  const bands=GRADE_BANDS.map(b=>({key:b.key,label:b.label,count:0}));
  const invalidReasons={};
  let valid=0,empty=0,invalid=0,overMax=0;
  const rosterIds=new Set();
  for(const s of roster){
    rosterIds.add(String(s.id));
    const parsed=parseGradeRawValue(Object.prototype.hasOwnProperty.call(scores,s.id)?scores[s.id]:undefined);
    if(parsed.kind==="empty"){empty++;continue;}
    if(parsed.kind==="invalid"){invalid++;invalidReasons[parsed.reason]=(invalidReasons[parsed.reason]||0)+1;continue;}
    if(!max.valid){invalid++;invalidReasons.maxScore=(invalidReasons.maxScore||0)+1;continue;}
    valid++;
    if(gradeDecimalCompare(gradeDecimalOf(parsed.text),gradeDecimalOf(max.text))>0)overMax++;
    bands[gradeBandIndex(parsed.text,max.text)].count++;
  }
  const outsideRoster=Object.keys(scores).filter(id=>!rosterIds.has(String(id))&&parseGradeRawValue(scores[id]).kind!=="empty").length;
  bands.forEach(b=>{b.percent=valid>0?b.count/valid*100:null;});
  return {total:roster.length,valid,empty,invalid,overMax,outsideRoster,invalidReasons,max,bands};
}
function formatGradeBandPercent(p){return p===null||!Number.isFinite(p)?"—":`${p.toFixed(1)}%`}
function gradeBandButtonHtml(item,source){
  const label=`查看「${String(item?.title??"")}」的成績級距`;
  return `<button type="button" class="grade-band-btn" data-grade-band="${escapeAttr(String(item?.id??""))}" data-grade-band-source="${source}" aria-label="${escapeAttr(label)}" title="${escapeAttr(label)}" onclick="openGradeBandsFromButton(event,this)">級距</button>`;
}
var __gradeBandModal=null; // {opener, itemId, source} while the grade-band view is open (var: no TDZ for shared modal helpers)
function openGradeBandsFromButton(event,button){
  // 按鈕位於可點擊的成績登記卡片內：阻止事件冒泡，避免同時開啟成績編輯。
  event?.stopPropagation?.();event?.preventDefault?.();
  openGradeBands(button?.dataset?.gradeBand,button);
}
function openGradeBands(itemId,opener){
  const item=(data.gradeItems||[]).find(g=>String(g.id)===String(itemId));
  if(!item){toast("找不到這個評量項目");return;}
  const r=computeGradeBandSummary(item,data.students);
  const maxText=r.max.valid?formatGradeNumber(r.max.value):`無效（${r.max.reason}）`;
  const reasonRows=Object.entries(r.invalidReasons).map(([k,n])=>`<li>${escapeHtml(GRADE_INVALID_REASON_LABELS[k]||k)}：${n} 人</li>`).join("");
  const peak=Math.max(0,...r.bands.map(b=>b.count));
  const notes=[];
  if(!r.max.valid)notes.push(`<p class="grade-band-alert" role="note">此評量的滿分設定${escapeHtml(r.max.reason)}，無法換算百分制。已登記的分數列為異常（不會默認以 100 分換算）；未登記仍列為未登記。</p>`);
  if(r.overMax>0)notes.push(`<p class="grade-band-note" role="note">有 ${r.overMax} 筆分數超過滿分，已計入「90分以上」。</p>`);
  if(r.outsideRoster>0)notes.push(`<p class="grade-band-note" role="note">另有 ${r.outsideRoster} 筆不在目前學生名單中的分數紀錄，未計入統計（資料仍保留，未刪除）。</p>`);
  if(r.total===0)notes.push(`<p class="grade-band-note" role="note">目前班級沒有學生名單。</p>`);
  const body=`<div class="grade-band-view">
    <div class="grade-band-scroll" tabindex="0" role="region" aria-label="級距統計內容">
      <div class="grade-band-head">
        <p class="grade-band-title">${escapeHtml(item.title)}</p>
        <p class="grade-band-meta"><span>科目：${escapeHtml(gradeSubjectName(item.subjectId||""))}</span><span>原始滿分：${escapeHtml(maxText)}</span>${gradeTermsEnabled()?`<span>區段：${escapeHtml(GRADE_TERM_LABELS[gradeTermOf(item)])}</span>`:""}</p>
      </div>
      <dl class="grade-band-counts">
        <div><dt>全班人數</dt><dd>${r.total}</dd></div>
        <div><dt>有效登記</dt><dd>${r.valid}</dd></div>
        <div><dt>未登記</dt><dd>${r.empty}</dd></div>
        <div class="${r.invalid?"has-invalid":""}"><dt>異常</dt><dd>${r.invalid}</dd></div>
      </dl>
      ${notes.join("")}
      ${reasonRows?`<div class="grade-band-reasons"><strong>異常原因</strong><ul>${reasonRows}</ul></div>`:""}
      <table class="grade-band-table">
        <caption class="grade-band-caption">各級距人數與占比（占比分母：有效登記 ${r.valid} 人）</caption>
        <thead><tr><th scope="col">級距（百分制）</th><th scope="col">人數</th><th scope="col">占比</th></tr></thead>
        <tbody>${r.bands.map(b=>`<tr><th scope="row">${escapeHtml(b.label)}</th><td>${b.count}</td><td><span class="grade-band-pctcell"><span class="grade-band-bar" aria-hidden="true"><span style="width:${peak>0?(b.count/peak*100).toFixed(1):0}%"></span></span><span class="grade-band-percent">${formatGradeBandPercent(b.percent)}</span></span></td></tr>`).join("")}</tbody>
      </table>
      <details class="grade-band-rules" open>
        <summary>計算規則</summary>
        <ul>
          <li>以「原始分數 ÷ 滿分 × 100」換算百分制後分級，分級前不四捨五入（例如 89.99 屬於「80分至未滿90分」）。只用於顯示與統計，不改寫原始分數。</li>
          <li>只統計目前班級名單中的學生；已不在名單中的分數紀錄不計入，也不刪除。</li>
          <li>空白或未填為「未登記」；已登記的 0 分是有效分數，歸入「未滿60分」。</li>
          <li>負分、非數字、非有限數值或型別不符列為「異常」，不當成 0 分；滿分無效時，已登記的分數也列為異常。</li>
          <li>超過滿分的分數計入「90分以上」，並另外標示筆數。</li>
          <li>占比以有效登記人數為分母，顯示至小數一位；有效登記為 0 時顯示「—」。</li>
        </ul>
      </details>
    </div>
    <div class="modal-actions grade-band-actions"><button type="button" class="primary" id="gradeBandCloseBtn" onclick="closeModal()">關閉</button></div>
  </div>`;
  showModal("成績級距",body);
  const dialog=document.querySelector("#modalBackdrop .modal");
  dialog?.setAttribute("aria-labelledby","modalTitle");
  __gradeBandModal={opener:opener||null,itemId:String(item.id),source:opener?.dataset?.gradeBandSource||""};
  document.getElementById("gradeBandCloseBtn")?.focus();
}
// 關閉後把焦點還給原按鈕；若畫面已重繪，改找同一評量、同一入口的按鈕。
function restoreGradeBandFocus(state){
  if(!state)return;
  let target=state.opener&&state.opener.isConnected?state.opener:null;
  if(!target){
    target=[...document.querySelectorAll("button[data-grade-band]")].find(b=>b.dataset.gradeBand===state.itemId&&b.dataset.gradeBandSource===state.source)||null;
  }
  if(target&&typeof target.focus==="function")target.focus();
}
function gradeBandModalOpen(){
  return Boolean(__gradeBandModal)&&!document.getElementById("modalBackdrop")?.classList.contains("hidden")&&Boolean(document.querySelector("#modalBody .grade-band-view"));
}
document.addEventListener("keydown",event=>{
  if(!gradeBandModalOpen())return;
  if(event.key==="Escape"){event.preventDefault();closeModal();return;}
  if(event.key!=="Tab")return;
  // 焦點只在級距視窗內循環：× → 內容捲動區 → 規則摘要 → 關閉 → ×。
  const dialog=document.querySelector("#modalBackdrop .modal");
  const focusable=[...dialog.querySelectorAll('button,[href],summary,[tabindex]:not([tabindex="-1"])')].filter(el=>!el.disabled&&el.offsetParent!==null);
  if(!focusable.length)return;
  const first=focusable[0],last=focusable[focusable.length-1];
  if(!dialog.contains(document.activeElement)){event.preventDefault();first.focus();return;}
  if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}
  else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
});
// 區段設定集中管理所有成績項目：每列三選一，資料模型單值，無法同時計入兩區。
function openGradeTermSettings(){
  const items=[...(data.gradeItems||[])].sort((a,b)=>(a.date||"").localeCompare(b.date||"")||String(a.title||"").localeCompare(String(b.title||""),"zh-Hant",{numeric:true}));
  const rows=items.length?items.map((item,index)=>{
    const selected=gradeTermOf(item);
    const options=[["","不計入"],["midterm","期中"],["final","期末"]];
    return `<div class="grade-term-item-row">
      <div class="grade-term-item-info"><strong>${escapeHtml(item.title)}</strong>
        <small>${escapeHtml(gradeSubjectName(item.subjectId||""))} · ${escapeHtml(formatDate(item.date))} · 滿分 ${formatGradeNumber(item.maxScore)}</small></div>
      <div class="grade-term-radio-set" role="radiogroup" aria-label="${escapeAttr(item.title)} 計入區段">
        ${options.map(([term,label])=>`<label class="grade-term-choice"><input type="radio" name="grade-term-${index}" value="${term}" ${selected===term?"checked":""}><span>${label}</span></label>`).join("")}
      </div>
    </div>`;
  }).join(""):`<div class="empty">還沒有成績項目。建立項目後就可以在這裡指定期中或期末。</div>`;
  showModal("期中／期末成績設定",`<form id="gradeTermSettingsForm" class="grade-term-settings-form">
    <label class="grade-term-enable-option"><input type="checkbox" id="gradeTermsEnabledInput" ${gradeTermsEnabled()?"checked":""}>
      <span><strong>啟用期中／期末區段</strong><small>啟用後，成績總覽可切換「全部／期中／期末」。停用只會隱藏區段切換，不會清除原始成績或已設定的歸屬。</small></span>
    </label>
    <p class="grade-term-notice">每筆評量只能選擇一個區段，也可以選擇「不計入」。期中與期末不會重複計算同一項目。</p>
    <fieldset class="grade-term-item-list" id="gradeTermItemList" ${gradeTermsEnabled()?"":"disabled"}>
      <legend>評量項目歸屬（${items.length} 項）</legend>
      ${rows}
    </fieldset>
    <div class="modal-actions"><button type="button" class="secondary" onclick="closeModal()">取消</button><button type="submit" class="primary">儲存設定</button></div>
  </form>`);
  const enabledInput=document.getElementById("gradeTermsEnabledInput");
  const fieldset=document.getElementById("gradeTermItemList");
  enabledInput.addEventListener("change",()=>{fieldset.disabled=!enabledInput.checked});
  document.getElementById("gradeTermSettingsForm").addEventListener("submit",e=>{
    e.preventDefault();
    const enabled=enabledInput.checked;
    if(!data.settings)data.settings={};
    data.settings.gradeTermsEnabled=enabled;
    if(enabled){
      items.forEach((item,index)=>{
        const selected=document.querySelector(`input[name="grade-term-${index}"]:checked`);
        item.gradeTerm=selected&&(selected.value==="midterm"||selected.value==="final")?selected.value:"";
      });
    }
    saveData();closeModal();renderGradebook();toast("期中／期末設定已儲存");
  });
}
function openSubjectManager(){
  showModal("科目管理",`<div class="subject-manager"><div id="subjectManagerList">${data.subjects.map((s,i)=>`<div class="subject-row"><input value="${escapeAttr(s.name)}" data-subject-name="${s.id}"><button type="button" class="danger-btn compact" onclick="deleteSubject('${s.id}')">刪除</button></div>`).join("")||'<div class="empty">尚無科目</div>'}</div>
    <div class="subject-add-row"><input id="newSubjectName" placeholder="新增科目名稱"><button type="button" class="secondary" onclick="addSubject()">＋新增</button></div>
    <div class="modal-actions"><button type="button" class="secondary" onclick="closeModal()">取消</button><button type="button" class="primary" onclick="saveSubjectNames()">儲存</button></div></div>`);
}
function addSubject(){const input=document.getElementById("newSubjectName"),name=input?.value.trim();if(!name){toast("請輸入科目名稱");return}if(data.subjects.some(s=>s.name===name)){toast("已有相同科目");return}data.subjects.push({id:uid("sub"),name});saveData();openSubjectManager()}
function saveSubjectNames(){document.querySelectorAll("[data-subject-name]").forEach(i=>{const s=data.subjects.find(x=>x.id===i.dataset.subjectName),name=i.value.trim();if(s&&name)s.name=name});saveData();closeModal();renderGradebook();toast("科目已更新")}
function deleteSubject(id){const s=data.subjects.find(x=>x.id===id);if(!s)return;const used=data.gradeItems.some(g=>g.subjectId===id);if(!confirm(used?`「${s.name}」已有成績項目。刪除科目後，這些項目會改為未分類。確定刪除嗎？`:`確定刪除「${s.name}」嗎？`))return;data.gradeItems.forEach(g=>{if(g.subjectId===id)g.subjectId=""});data.subjects=data.subjects.filter(x=>x.id!==id);if(gradeSubjectFilter===id)gradeSubjectFilter="all";saveData();openSubjectManager()}
function ensureGradeCorrectionAssignment(item){
  if(!item?.trackCorrection)return null;
  let assignment=data.assignments.find(a=>a.id===item.correctionAssignmentId);
  if(!assignment){
    assignment={
      id:uid("a"),date:item.date,subject:"",title:`${item.title}訂正`,
      createdAt:new Date().toISOString(),dashboardArchived:false,sourceGradeItemId:item.id
    };
    data.assignments.push(assignment);
    item.correctionAssignmentId=assignment.id;
  }else{
    assignment.title=`${item.title}訂正`;
    assignment.date=item.date;
    assignment.sourceGradeItemId=item.id;
  }
  syncGradeCorrectionRecords(item,assignment);
  markPastPendingAssignmentsMissing(data);
  return assignment;
}
function syncGradeCorrectionRecords(item,assignment){
  if(!item||!assignment)return;
  data.students.forEach(s=>{
    let r=getRecord(assignment.id,s.id);
    if(!r){
      r={assignmentId:assignment.id,studentId:s.id,status:"pending",note:""};
      data.records.push(r);
    }
    const raw=item.scores?.[s.id];
    const n=raw===null||raw===undefined||raw===""?null:Number(raw);
    // 只有已登記且等於滿分時自動標示「已交」；非滿分不覆蓋教師已手動調整的狀態。
    if(n!==null&&Number.isFinite(n)&&n===Number(item.maxScore))r.status="completed";
  });
}
function removeGradeCorrectionAssignment(item){
  if(!item?.correctionAssignmentId)return;
  data.assignments=data.assignments.filter(a=>a.id!==item.correctionAssignmentId);
  data.records=data.records.filter(r=>r.assignmentId!==item.correctionAssignmentId);
  item.correctionAssignmentId=null;
}
function openNewGradeItem(){
  if(!data.students.length){toast("請先建立學生名單");return}
  showModal("新增成績項目",`
    <form id="newGradeItemForm" class="modal-form">
      <label><span>科目</span><select id="gradeItemSubject" required><option value="">請選擇科目</option>${data.subjects.map(s=>`<option value="${escapeAttr(s.id)}">${escapeHtml(s.name)}</option>`).join("")}</select></label>
      <label><span>項目名稱</span><input id="gradeItemTitle" placeholder="例如：第一次小考" required></label>
      <label><span>日期</span><input type="date" id="gradeItemDate" value="${localDateString()}" required></label>
      <label><span>滿分</span><input type="number" id="gradeItemMax" min="0.1" step="0.1" value="100" required></label>
      ${gradeTermsEnabled()?`<label><span>計入區段</span><select id="newGradeTerm"><option value="">不計入</option><option value="midterm">期中</option><option value="final">期末</option></select></label>`:""}
      <label class="grade-assignment-option"><input type="checkbox" id="gradeTrackCorrection"><span><b>新增到作業</b><small>建立「成績項目＋訂正」作業；滿分學生會自動標示為完成</small></span></label>
      <div class="modal-actions"><button type="button" class="secondary" onclick="closeModal()">取消</button><button class="primary" type="submit">建立</button></div>
    </form>`);
  document.getElementById("newGradeItemForm").addEventListener("submit",e=>{
    e.preventDefault();
    const subjectId=document.getElementById("gradeItemSubject").value,title=document.getElementById("gradeItemTitle").value.trim(),date=document.getElementById("gradeItemDate").value,maxScore=Number(document.getElementById("gradeItemMax").value),trackCorrection=document.getElementById("gradeTrackCorrection").checked;
    if(!subjectId||!title||!date||!Number.isFinite(maxScore)||maxScore<=0){toast("請完整填寫成績項目");return}
    const rawTerm=document.getElementById("newGradeTerm")?.value||"";
    const gradeTerm=rawTerm==="midterm"||rawTerm==="final"?rawTerm:"";
    const gradeItem={id:uid("g"),subjectId,title,date,maxScore,scores:{},createdAt:new Date().toISOString(),trackCorrection,correctionAssignmentId:null,gradeTerm};
    data.gradeItems.push(gradeItem);
    if(trackCorrection)ensureGradeCorrectionAssignment(gradeItem);
    saveData();closeModal();setPage("gradebook");toast(trackCorrection?"已建立成績項目與訂正作業":"已建立成績項目");
  });
}
function openGradeItem(id){
  const item=data.gradeItems.find(g=>g.id===id);if(!item)return;
  const students=[...data.students].sort((a,b)=>a.number-b.number),st=gradeStats(item);
  showModal(escapeHtml(item.title),`
    <div class="grade-editor-head">
      <div><strong>${escapeHtml(gradeSubjectName(item.subjectId||""))}｜${formatDate(item.date)}</strong><span>滿分 ${formatGradeNumber(item.maxScore)} ${gradeTermBadge(item)}</span></div>
      <div class="grade-editor-stats"><span>已登記 <b id="gradeEnteredCount">${st.count}</b> / ${students.length}</span><span>平均 <b id="gradeAvg">${formatGradeNumber(st.avg)}</b></span><span>最高 <b id="gradeMax">${formatGradeNumber(st.max)}</b></span><span>最低 <b id="gradeMin">${formatGradeNumber(st.min)}</b></span></div>
    </div>
    <div class="grade-entry-list">${students.map(s=>{
      const raw=item.scores?.[s.id],value=raw===null||raw===undefined?"":raw;
      return `<label class="grade-entry-row"><span class="grade-student"><b>${String(s.number).padStart(2,"0")}</b>${escapeHtml(s.name)}</span><input class="grade-score-input" data-grade-student="${s.id}" type="number" min="0" max="${item.maxScore}" step="0.1" inputmode="decimal" value="${escapeAttr(value)}" placeholder="未登記"><span class="grade-denominator">/ ${formatGradeNumber(item.maxScore)}</span></label>`;
    }).join("")}</div>
    <div class="modal-actions grade-actions"><button type="button" class="danger-btn" onclick="deleteGradeItem('${item.id}')">刪除此項目</button><button type="button" class="secondary" onclick="editGradeItem('${item.id}')">編輯項目</button><button type="button" class="primary" onclick="saveGradeEntries('${item.id}')">儲存成績</button></div>`);
}
function saveGradeEntries(id){
  const item=data.gradeItems.find(g=>g.id===id);if(!item)return;
  const next={...(item.scores||{})};
  let invalid=false;
  document.querySelectorAll("[data-grade-student]").forEach(input=>{
    const raw=input.value.trim(),sid=input.dataset.gradeStudent;
    if(raw===""){delete next[sid];input.classList.remove("invalid");return}
    const n=Number(raw);
    if(!Number.isFinite(n)||n<0||n>Number(item.maxScore)){invalid=true;input.classList.add("invalid");return}
    input.classList.remove("invalid");next[sid]=n;
  });
  if(invalid){toast(`成績需介於 0 到 ${formatGradeNumber(item.maxScore)} 之間`);return}
  item.scores=next;
  if(item.trackCorrection)ensureGradeCorrectionAssignment(item);
  saveData();openGradeItem(id);toast("成績已儲存");
}
function editGradeItem(id){
  const item=data.gradeItems.find(g=>g.id===id);if(!item)return;
  showModal("編輯成績項目",`<form id="editGradeItemForm" class="modal-form">
    <label><span>科目</span><select id="editGradeSubject" required>${data.subjects.map(s=>`<option value="${escapeAttr(s.id)}" ${s.id===item.subjectId?"selected":""}>${escapeHtml(s.name)}</option>`).join("")}<option value="" ${!item.subjectId?"selected":""}>未分類</option></select></label>
    <label><span>項目名稱</span><input id="editGradeTitle" value="${escapeAttr(item.title)}" required></label>
    <label><span>日期</span><input type="date" id="editGradeDate" value="${escapeAttr(item.date)}" required></label>
    <label><span>滿分</span><input type="number" id="editGradeMaxScore" min="0.1" step="0.1" value="${item.maxScore}" required></label>
    ${gradeTermsEnabled()?`<label><span>計入區段</span><select id="editGradeTerm"><option value="" ${gradeTermOf(item)===""?"selected":""}>不計入</option><option value="midterm" ${gradeTermOf(item)==="midterm"?"selected":""}>期中</option><option value="final" ${gradeTermOf(item)==="final"?"selected":""}>期末</option></select></label>`:""}
    <label class="grade-assignment-option"><input type="checkbox" id="editGradeTrackCorrection" ${item.trackCorrection?"checked":""}><span><b>新增到作業</b><small>建立「成績項目＋訂正」作業；滿分學生會自動標示為完成</small></span></label>
    <div class="modal-actions"><button type="button" class="secondary" onclick="openGradeItem('${id}')">取消</button><button class="primary" type="submit">儲存</button></div></form>`);
  document.getElementById("editGradeItemForm").addEventListener("submit",e=>{
    e.preventDefault();
    const subjectId=document.getElementById("editGradeSubject").value,title=document.getElementById("editGradeTitle").value.trim(),date=document.getElementById("editGradeDate").value,maxScore=Number(document.getElementById("editGradeMaxScore").value),trackCorrection=document.getElementById("editGradeTrackCorrection").checked;
    if(!title||!date||!Number.isFinite(maxScore)||maxScore<=0){toast("請完整填寫項目資料");return}
    const over=Object.values(item.scores||{}).some(v=>v!==""&&Number(v)>maxScore);
    if(over&&!confirm("目前已有成績高於新的滿分。仍要修改嗎？超過滿分的既有成績會保留，但下次儲存前需先修正。"))return;
    if(item.trackCorrection&&!trackCorrection&&item.correctionAssignmentId){
      const hasProgress=data.records.some(r=>r.assignmentId===item.correctionAssignmentId&&r.status!=="pending"&&r.status!=="completed");
      const msg=hasProgress?"訂正作業已有手動追蹤紀錄。取消「新增到作業」會刪除該作業與所有學生狀態，確定繼續嗎？":"取消「新增到作業」會移除對應的訂正作業，確定繼續嗎？";
      if(!confirm(msg))return;
      removeGradeCorrectionAssignment(item);
    }
    item.subjectId=subjectId;item.title=title;item.date=date;item.maxScore=maxScore;item.trackCorrection=trackCorrection;
    const chosenTerm=document.getElementById("editGradeTerm")?.value;
    if(chosenTerm!==undefined)item.gradeTerm=chosenTerm==="midterm"||chosenTerm==="final"?chosenTerm:"";
    if(trackCorrection)ensureGradeCorrectionAssignment(item);
    saveData();openGradeItem(id);toast("項目已更新");
  });
}
function deleteGradeItem(id){
  const item=data.gradeItems.find(g=>g.id===id);if(!item||!confirm(`確定刪除「${item.title}」及其全部成績嗎？`))return;
  removeGradeCorrectionAssignment(item);
  data.gradeItems=data.gradeItems.filter(g=>g.id!==id);saveData();closeModal();setPage("gradebook");toast("已刪除成績項目");
}

let assignmentReturnStudentId=null;
let assignmentModalOpenFromStudent=false;
let studentTrackingIncludeCompleted=false;
// 學生個別作業視窗：排序欄位（日期／名稱）和方向（遞增／遞減）均可設定。
// 每個欄位分別保留最後使用的方向；初始值沿用 v2.91：日期新到舊、名稱遞增。
// 僅影響教師檢視順序，不能修改作業日期或「今日作業提醒」的優先排序。
let studentTrackingSortMode="date";
const studentTrackingSortDirections={date:"desc",name:"asc"};
// 個別學生作業追蹤：缺交、待訂正固定優先；其餘狀態接續排列。
// 各優先群組內才依教師選擇的日期／名稱及 ↑↓ 排序，避免方向切換將急件移到底部。
function studentTrackingStatusPriority(status){
  if(status==="missing")return 0;
  if(status==="correction")return 1;
  return 2;
}
function studentTrackingHistorySort(items,mode=studentTrackingSortMode){
  const direction=studentTrackingSortDirections[mode]==="desc"?-1:1;
  return [...items].sort((x,y)=>{
    const priority=studentTrackingStatusPriority(x.r?.status)-studentTrackingStatusPriority(y.r?.status);
    if(priority)return priority;
    const nameCompare=String(x.a.title||"").localeCompare(String(y.a.title||""),"zh-Hant",{numeric:true,sensitivity:"base"});
    const dateCompare=String(x.a.date||"").localeCompare(String(y.a.date||""));
    const primary=mode==="name"?nameCompare:dateCompare;
    // 同日依名稱升冪；同名依日期新到舊，結果穩定且容易查找。
    const secondary=mode==="name"?-dateCompare:nameCompare;
    return direction*primary||secondary||String(x.a.id||"").localeCompare(String(y.a.id||""));
  });
}
function refreshStudentTrackingSort(studentId){
  const modal=document.querySelector("#modalBackdrop .modal");
  const scroll=modal?.scrollTop||0;
  openStudent(studentId);
  const updatedModal=document.querySelector("#modalBackdrop .modal");
  if(updatedModal)updatedModal.scrollTop=scroll;
}
function setStudentTrackingSort(mode,studentId){
  if(mode!=="date" && mode!=="name")return;
  if(studentTrackingSortMode===mode)return;
  studentTrackingSortMode=mode;
  refreshStudentTrackingSort(studentId);
}
function toggleStudentTrackingSortDirection(studentId){
  const mode=studentTrackingSortMode;
  studentTrackingSortDirections[mode]=studentTrackingSortDirections[mode]==="asc"?"desc":"asc";
  refreshStudentTrackingSort(studentId);
}

function toggleStudentCompleted(studentId){
  studentTrackingIncludeCompleted=!studentTrackingIncludeCompleted;
  openStudent(studentId);
}
function updateStudentTrackingStatus(assignmentId,studentId,select){
  if(!STATUS_ORDER.includes(select?.value))return;
  const modal=document.querySelector("#modalBackdrop .modal");
  const scroll=modal?.scrollTop||0;
  // 使用作業管理的原始 setStatus：狀態、人工註記、儲存及提醒同步共用。
  setStatus(assignmentId,studentId,select);
  openStudent(studentId);
  const updatedModal=document.querySelector("#modalBackdrop .modal");
  if(updatedModal)updatedModal.scrollTop=scroll;
}

function openStudent(studentId){
  const s=data.students.find(x=>x.id===studentId);
  if(!s)return;
  // 完成紀錄預設隱藏以免清單過長；教師仍可切到完整清單更正已完成狀態。
  const allHistory=studentTrackingHistorySort(data.assignments
    .map(a=>({a,r:getRecord(a.id,s.id)||{status:"pending",note:""}})));
  const history=studentTrackingIncludeCompleted?allHistory:allHistory.filter(x=>x.r.status!=="completed");
  const missing=allHistory.filter(x=>x.r.status==="missing").length;
  const correction=allHistory.filter(x=>x.r.status==="correction").length;
  const completed=allHistory.filter(x=>x.r.status==="completed").length;
  showModal(`${String(s.number).padStart(2,"0")} ${s.name}`,`
    <div class="student-tracking-editor-head">
      <div class="assignment-summary">
        <span class="badge missing">缺交 ${missing}</span>
        <span class="badge correction">待訂正 ${correction}</span>
        <span class="badge completed">完成 ${completed}</span>
      </div>
      <div class="student-tracking-head-actions">
        <div class="student-tracking-sort" role="group" aria-label="學生作業排序">
          <button type="button" class="student-tracking-sort-btn ${studentTrackingSortMode==="date"?"active":""}" aria-pressed="${studentTrackingSortMode==="date"}" title="依日期排序" onclick="setStudentTrackingSort('date','${s.id}')">日期</button>
          <button type="button" class="student-tracking-sort-btn ${studentTrackingSortMode==="name"?"active":""}" aria-pressed="${studentTrackingSortMode==="name"}" title="依作業名稱排序" onclick="setStudentTrackingSort('name','${s.id}')">名稱</button>
          <button type="button" class="student-tracking-order-btn" aria-label="排序方向：目前${studentTrackingSortDirections[studentTrackingSortMode]==="asc"?"遞增":"遞減"}，點選切換為${studentTrackingSortDirections[studentTrackingSortMode]==="asc"?"遞減":"遞增"}" title="${studentTrackingSortMode==="date"?(studentTrackingSortDirections.date==="asc"?"日期：舊到新":"日期：新到舊"):(studentTrackingSortDirections.name==="asc"?"名稱：前到後":"名稱：後到前")}" onclick="toggleStudentTrackingSortDirection('${s.id}')">${studentTrackingSortDirections[studentTrackingSortMode]==="asc"?"↑":"↓"}</button>
        </div>
        <button type="button" class="secondary student-completed-toggle" onclick="toggleStudentCompleted('${s.id}')" aria-pressed="${studentTrackingIncludeCompleted}">${studentTrackingIncludeCompleted?"隱藏已完成":"顯示已完成"}</button>
      </div>
    </div>
    <p class="muted student-tracking-help">缺交、待訂正自動置頂；同狀態依日期／名稱及 ↑↓ 排序。修改狀態會同步更新今日作業提醒。</p>
    <div class="student-tracking-edit-list">
      ${history.length?history.map(({a,r})=>`
        <div class="student-tracking-edit-row" data-assignment-id="${escapeAttr(a.id)}">
          <div class="student-tracking-edit-description">
            <div class="item-title">${escapeHtml(a.title||"未命名作業")}</div>
            <div class="student-tracking-row-links">
              <span class="item-sub">${escapeHtml(formatDate(a.date||""))}</span>
              <button type="button" class="student-tracking-open-assignment" onclick="assignmentReturnStudentId='${s.id}';assignmentModalOpenFromStudent=true;openAssignment('${a.id}')">查看全班作業 ›</button>
            </div>
          </div>
          <label class="student-tracking-status-label">
            <span>作業狀態</span>
            <select class="status-select ${escapeAttr(r.status)}" aria-label="${escapeAttr(a.title||"作業")}的狀態" onchange="updateStudentTrackingStatus('${a.id}','${s.id}',this)">
              ${STATUS_ORDER.map(st=>`<option value="${st}" ${r.status===st?"selected":""}>${STATUS_LABEL[st]}</option>`).join("")}
            </select>
          </label>
          <label class="student-tracking-note-label"><span>備註</span><input class="note-input" type="text" maxlength="200" placeholder="可選填備註" value="${escapeAttr(r.note||"")}" onchange="updateNote('${a.id}','${s.id}',this.value)" /></label>
        </div>`).join(""):`<div class="empty">${allHistory.length?"目前沒有其他未完成作業，可選擇「顯示已完成」查看歷史紀錄。":"尚無作業紀錄。"}</div>`}
    </div>
  `);
}
function openNewAssignment(){
  if(!data.students.length){
    toast("請先回到班級首頁，在「班級資料管理」建立學生名單");
    return;
  }
  showModal(
    "新增作業",
    `
      <form id="newAssignmentForm" class="modal-form">
        <label><span>日期</span><input type="date" id="newDate" value="${localDateString()}" required></label>
        <label><span>作業名稱</span><input id="newTitle" placeholder="例如：數學習作 P.42" required></label>
        <div class="modal-actions">
          <button type="button" class="secondary" onclick="closeModal()">取消</button>
          <button class="primary" type="submit">建立作業</button>
        </div>
      </form>
    `
  );
  document.getElementById("newAssignmentForm").addEventListener("submit", e=>{
    e.preventDefault();
    const assignment = {
      id:uid("a"),
      date:document.getElementById("newDate").value,
      subject:"",
      title:document.getElementById("newTitle").value.trim(),
      createdAt:new Date().toISOString(),
      dashboardArchived:false
    };
    data.assignments.push(assignment);
    data.students.forEach(s=>{
      data.records.push({assignmentId:assignment.id, studentId:s.id, status:"pending", note:""});
    });

    applyAttendanceForAssignment(assignment);
    markPastPendingAssignmentsMissing(data);
    const assignmentFilter = document.getElementById("assignmentDateFilter");
    if(assignmentFilter){
      assignmentFilter.value = assignment.date;
      assignmentFilterSyncedDay = localDateString();
    }
    showAllAssignmentsMode = false;
    const allAssignmentsBtn = document.getElementById("showAllAssignments");
    if(allAssignmentsBtn) allAssignmentsBtn.textContent = "顯示全部";

    saveData();
    closeModal();
    renderAssignments();
    openAssignment(assignment.id);
  });
}

function deleteAssignment(id){
  if(!confirm("確定要刪除這項作業及其所有紀錄嗎？")) return;
  const linkedGrade=data.gradeItems.find(g=>g.correctionAssignmentId===id);
  data.assignments = data.assignments.filter(a=>a.id!==id);
  data.records = data.records.filter(r=>r.assignmentId!==id);
  if(linkedGrade){
    linkedGrade.correctionAssignmentId=null;
    linkedGrade.trackCorrection=false;
  }
  saveData();
  const returnStudentId=assignmentReturnStudentId;
  assignmentReturnStudentId=null;
  assignmentModalOpenFromStudent=false;
  if(returnStudentId && currentPage==="students" && data.students.some(s=>s.id===returnStudentId))openStudent(returnStudentId);
  else closeModal();
  toast(linkedGrade?"作業已刪除，並已取消該成績項目的作業連動":"作業已刪除");
}

function parseRoster(text){
  const lines = text.split(/\n/).map(x=>x.trim()).filter(Boolean);
  return lines.map((line,i)=>{
    const match = line.match(/^(\d+)\s+(.+)$/);
    if(match) return {number:Number(match[1]), name:match[2].trim()};
    return {number:i+1, name:line};
  });
}

function saveClassSettings(e){
  e.preventDefault();
  const className = document.getElementById("classNameInput").value.trim();
  const roster = parseRoster(document.getElementById("studentRosterInput").value);
  const oldByNumber = new Map(data.students.map(s=>[s.number,s]));

  const newStudents = roster.map(item=>{
    const old = oldByNumber.get(item.number);
    if(old) return {...old, name:item.name};
    return {id:uid("s"), number:item.number, name:item.name};
  });

  const validIds = new Set(newStudents.map(s=>s.id));
  data.records = data.records.filter(r=>validIds.has(r.studentId));
  data.students = newStudents;
  data.class.name = className;

  data.assignments.forEach(a=>{
    data.students.forEach(s=>{
      if(!getRecord(a.id,s.id)){
        data.records.push({assignmentId:a.id, studentId:s.id, status:"pending", note:""});
      }
    });
  });

  data.attendance=(data.attendance||[]).filter(a=>validIds.has(a.studentId));
  data.assignments.forEach(applyAttendanceForAssignment);
  markPastPendingAssignmentsMissing(data);
  saveData();
  toast("班級資料已儲存");
}

function exportBackup(){
  const backup = {
    ...data,
    backupDate:new Date().toISOString()
  };
  const blob = new Blob([JSON.stringify(backup,null,2)],{type:"application/json"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const safeClass = (data.class.name || "班級").replace(/[\\/:*?"<>|]/g,"-");
  a.href = url;
  a.download = `作業追蹤備份-${safeClass}-${localDateString()}.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast("備份檔已匯出");
}

async function importBackup(file){
  if(!file) return;
  // Remember the class the file was chosen in, before the asynchronous read.
  const targetClassId = activeClassId;
  let parsed;
  try{
    parsed = JSON.parse(await file.text());
  }catch(e){
    alert("無法匯入這個檔案，請確認它是由本網站匯出的 JSON 備份。");
    return;
  }finally{
    document.getElementById("importInput").value="";
  }
  if(!targetClassId || activeClassId!==targetClassId){
    alert(CLASS_SWITCHED_DURING_IMPORT_MESSAGE);
    return;
  }
  const cls = store.classes.find(c=>c.id===targetClassId);
  if(!cls){
    alert("找不到目前班級，已取消匯入；資料未變更。");
    return;
  }
  if(isMultiClassRescueFile(parsed)){
    alert(MULTI_CLASS_RESCUE_MESSAGE);
    return;
  }
  const source=parsed?.data||parsed;
  let candidate;
  try{
    if(!isClassBackupData(source)) throw new Error("not a class backup");
    candidate = normalizeData(source);
  }catch(e){
    alert(INVALID_CLASS_BACKUP_MESSAGE);
    return;
  }
  const detail = `學生：${candidate.students.length} 人\n作業：${candidate.assignments.length} 項\n紀錄：${candidate.records.length} 筆`;
  if(!confirm(classImportConfirmMessage(data.class.name || cls.name, candidate.class.name, detail))) return;
  if(!(await isCrossTabCoordinationAvailable()) && !confirm(NO_COORDINATION_IMPORT_MESSAGE)) return;
  if(activeClassId!==targetClassId){
    alert(CLASS_SWITCHED_DURING_IMPORT_MESSAGE);
    return;
  }
  // Same naming rule saveData() applied before v2.101.
  const nextName = candidate.class.name || cls.name || "未命名班級";
  const saved = await commitClassImport(cls, candidate, nextName);
  finishClassImport(saved, ()=>{ if(activeClassId) renderPage(currentPage); else renderClassHome(); }, "備份匯入完成");
}

function clearAllData(){
  const first = confirm("這會清除目前班級中的所有學生、作業與聯絡簿紀錄。要繼續嗎？");
  if(!first) return;
  const second = confirm("再次確認：清除後若沒有備份，資料無法復原。");
  if(!second) return;
  const className = data.class.name;
  data = defaultData();
  data.class.name = className;
  saveData();
  toast("目前班級資料已清除");
}

function showModal(title, bodyHtml){
  document.getElementById("modalTitle").textContent = title;
  document.getElementById("modalBody").innerHTML = bodyHtml;
  // Keep assignment-only layout scoped to this modal, without :has() or override chains.
  document.querySelector("#modalBackdrop .modal")?.classList.toggle("assignment-detail-modal", bodyHtml.includes('class="assignment-modal-top"'));
  // v2.102: grade-band view only; any other modal content clears its state and dialog label.
  const isGradeBand=bodyHtml.includes('class="grade-band-view"');
  document.querySelector("#modalBackdrop .modal")?.classList.toggle("grade-band-modal", isGradeBand);
  if(!isGradeBand&&typeof __gradeBandModal!=="undefined"&&__gradeBandModal){
    __gradeBandModal=null;
    document.querySelector("#modalBackdrop .modal")?.removeAttribute("aria-labelledby");
  }
  document.getElementById("modalBackdrop").classList.remove("hidden");
}

function hideModal(){
  document.getElementById("modalBackdrop").classList.add("hidden");
  // v2.102: closing the grade-band view returns focus to the button that opened it.
  if(typeof __gradeBandModal!=="undefined"&&__gradeBandModal){
    const state=__gradeBandModal;__gradeBandModal=null;
    document.querySelector("#modalBackdrop .modal")?.removeAttribute("aria-labelledby");
    restoreGradeBandFocus(state);
  }
}
function closeModal(){
  if(assignmentModalOpenFromStudent && assignmentReturnStudentId && currentPage==="students"){
    const studentId=assignmentReturnStudentId;
    assignmentReturnStudentId=null;
    assignmentModalOpenFromStudent=false;
    if(data.students.some(s=>s.id===studentId)){
      openStudent(studentId);
      return;
    }
  }
  hideModal();
}

function toast(msg){
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(()=>el.classList.add("hidden"),1800);
}

function escapeHtml(str){
  return String(str).replace(/[&<>"']/g, s=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"}[s]));
}
function escapeAttr(str){ return escapeHtml(str); }

const drawStudentBtn=document.getElementById("drawStudentBtn");
if(drawStudentBtn) drawStudentBtn.addEventListener("click",drawRandomStudent);
const resetLotteryBtn=document.getElementById("resetLotteryBtn");
if(resetLotteryBtn) resetLotteryBtn.addEventListener("click",resetLottery);
document.querySelectorAll(".lottery-mode-btn").forEach(btn=>btn.addEventListener("click",()=>{
  const nextMode=btn.dataset.lotteryMode;
  if(nextMode!=="without-replacement" && nextMode!=="with-replacement") return;
  lotteryMode=nextMode;
  lotteryDrawnIds=[];
  lotteryLastStudentId=null;
  renderLottery();
}));

document.querySelectorAll(".timer-preset").forEach(btn=>btn.addEventListener("click",()=>{
  document.querySelectorAll(".timer-preset").forEach(x=>x.classList.toggle("active",x===btn));
  setPomodoroDuration(Number(btn.dataset.minutes),btn.dataset.label);
}));
const applyCustomTimerBtn=document.getElementById("applyCustomTimerBtn");
if(applyCustomTimerBtn) applyCustomTimerBtn.addEventListener("click",()=>{
  const input=document.getElementById("customTimerMinutes");
  const minutes=Math.max(1,Math.min(180,Number(input?.value)||10));
  if(input) input.value=String(minutes);
  document.querySelectorAll(".timer-preset").forEach(x=>x.classList.remove("active"));
  setPomodoroDuration(minutes,`自訂 ${minutes} 分鐘`);
});
const timerStartPauseBtn=document.getElementById("timerStartPauseBtn");
if(timerStartPauseBtn) timerStartPauseBtn.addEventListener("click",togglePomodoro);
const timerResetBtn=document.getElementById("timerResetBtn");
if(timerResetBtn) timerResetBtn.addEventListener("click",resetPomodoro);

document.querySelectorAll(".tab").forEach(btn=>btn.addEventListener("click",()=>setPage(btn.dataset.page)));
document.getElementById("addGradeItemBtn")?.addEventListener("click",openNewGradeItem);
document.querySelectorAll("[data-grade-view]").forEach(btn=>btn.addEventListener("click",()=>{gradebookView=btn.dataset.gradeView;renderGradebook()}));
document.getElementById("gradeSubjectFilter")?.addEventListener("change",e=>{gradeSubjectFilter=e.target.value;renderGradebook()});
document.getElementById("manageSubjectsBtn")?.addEventListener("click",openSubjectManager);
document.getElementById("gradeTermSettingsBtn")?.addEventListener("click",openGradeTermSettings);
document.getElementById("exportGradeExcelBtn")?.addEventListener("click",openGradeExcelExport);
document.querySelectorAll("[data-grade-term-view]").forEach(btn=>btn.addEventListener("click",()=>changeGradeOverviewTerm(btn.dataset.gradeTermView)));
document.getElementById("addClassBtn").addEventListener("click",openAddClass);
document.getElementById("classDataBtn").addEventListener("click",openClassDataPanel);
document.getElementById("backToClassHome").addEventListener("click",leaveClass);
const noticeMemoBtn = document.getElementById("noticeMemoBtn");
if(noticeMemoBtn){
  noticeMemoBtn.addEventListener("click", openNoticeMemo);
}
document.getElementById("addAssignmentBtn").addEventListener("click",openNewAssignment);
document.getElementById("assignmentGroupsBtn")?.addEventListener("click",openAssignmentGroups);
document.getElementById("assignmentDateFilter").addEventListener("change",()=>{
  assignmentFilterSyncedDay=localDateString();
  showAllAssignmentsMode=false;
  renderAssignments();
});
document.getElementById("showAllAssignments").addEventListener("click",()=>{
  showAllAssignmentsMode=!showAllAssignmentsMode;
  document.getElementById("showAllAssignments").textContent = showAllAssignmentsMode ? "依日期篩選" : "顯示全部";
  renderAssignments();
});
document.getElementById("assignmentKeyword")?.addEventListener("input",renderAssignments);
["assignmentSearchStart","assignmentSearchEnd"].forEach(id=>{
  document.getElementById(id)?.addEventListener("change",renderAssignments);
});
document.getElementById("clearAssignmentKeyword")?.addEventListener("click",()=>{
  ["assignmentKeyword","assignmentSearchStart","assignmentSearchEnd"].forEach(id=>{
    const field=document.getElementById(id);
    if(field)field.value="";
  });
  renderAssignments();
});
document.getElementById("contactDateFilter").addEventListener("change",()=>{
  contactFilterSyncedDay=localDateString();
  showAllContactItemsMode=false;
  renderContactBook();
});
document.getElementById("showAllContactItems").addEventListener("click",()=>{
  showAllContactItemsMode=!showAllContactItemsMode;
  document.getElementById("showAllContactItems").textContent = showAllContactItemsMode ? "依日期篩選" : "顯示全部";
  renderContactBook();
});
document.getElementById("addContactItemBtn").addEventListener("click",openNewContactItem);
document.getElementById("studentSearch").addEventListener("input",renderStudents);
document.getElementById("attendanceDate")?.addEventListener("change",renderAttendance);
document.getElementById("classForm").addEventListener("submit",saveClassSettings);
document.getElementById("exportBtn").addEventListener("click",exportBackup);
document.getElementById("importInput").addEventListener("change",e=>importBackup(e.target.files[0]));
document.getElementById("clearBtn").addEventListener("click",clearAllData);
document.getElementById("modalClose").addEventListener("click",closeModal);
document.getElementById("modalBackdrop").addEventListener("click",e=>{
  if(e.target.id==="modalBackdrop") closeModal();
});

// v3.26 classroom tool bindings
document.querySelectorAll(".score-mode-tab").forEach(btn=>{
  btn.addEventListener("click",()=>setScoreMode(btn.dataset.scoreMode));
});
const marqueeInputEl=document.getElementById("marqueeInput");
if(marqueeInputEl) marqueeInputEl.addEventListener("input",renderMarquee);
const marqueeSpeedEl=document.getElementById("marqueeSpeed");
if(marqueeSpeedEl) marqueeSpeedEl.addEventListener("change",renderMarquee);
const marqueeStartEl=document.getElementById("marqueeStartBtn");
if(marqueeStartEl) marqueeStartEl.addEventListener("click",startMarquee);
const marqueeStopEl=document.getElementById("marqueeStopBtn");
if(marqueeStopEl) marqueeStopEl.addEventListener("click",stopMarquee);
document.querySelectorAll(".noise-mode-btn").forEach(btn=>btn.addEventListener("click",()=>setNoiseMode(btn.dataset.noiseMode)));
noiseEl("noiseStartBtn")?.addEventListener("click",startNoiseMonitor);
noiseEl("noiseStopBtn")?.addEventListener("click",stopNoiseMonitor);
noiseEl("challengeResetBtn")?.addEventListener("click",resetChallenge);
["noiseSensitivity","noiseThreshold","noiseHold","noiseCooldown","noiseAlertMode","challengeTarget"].forEach(id=>noiseEl(id)?.addEventListener("input",renderNoiseTool));
document.querySelectorAll("[data-noise-standard]").forEach(btn=>btn.addEventListener("click",()=>setNoiseStandard(btn.dataset.noiseStandard)));
noiseEl("noiseCalibrateBtn")?.addEventListener("click",startNoiseCalibration);
noiseEl("noiseThreshold")?.addEventListener("input",()=>{noiseStandard="custom";renderNoiseTool()});


openSyncDb();
updateAllClassesForDate();
__lastRenderedReviewSlot=currentReviewSlot();
renderClassHome();

startDateRolloverGuards();



document.getElementById("applySeatGridBtn")?.addEventListener("click",applySeatGrid);
document.getElementById("randomSeatsBtn")?.addEventListener("click",randomizeSeats);
document.getElementById("seatCandidatesBtn")?.addEventListener("click",openSeatCandidates);
document.getElementById("exportSeatPngBtn")?.addEventListener("click",exportSeatPng);
document.getElementById("clearSeatsBtn")?.addEventListener("click",clearSeats);
document.getElementById("seatViewBtn")?.addEventListener("click",toggleSeatView);
document.getElementById("seatPresentationBtn")?.addEventListener("click",()=>toggleSeatPresentation(false));
document.addEventListener("keydown",event=>{
  if(event.key==="Escape" && document.getElementById("seatRoom")?.classList.contains("presentation")){
    event.preventDefault();toggleSeatPresentation(true);
  }else if(event.key==="Escape" && reminderDisplayMode){event.preventDefault();toggleReminderDisplay(true);}
});

document.getElementById("seatSettingsBtn")?.addEventListener("click",openSeatSettings);
document.getElementById("seatHistoryBtn")?.addEventListener("click",openSeatHistory);
document.getElementById("saveSeatSnapshotBtn")?.addEventListener("click",()=>saveSeatHistory("手動儲存"));


// v2.79: Native Safari date controls align their internal segments inconsistently.
// Show a centered, non-interactive visual label while preserving the native picker.
function syncAssignmentDateDisplays(){
  for(const id of ["assignmentSearchStart","assignmentSearchEnd"]){
    const input=document.getElementById(id);
    const display=input?.parentElement?.querySelector(".assignment-date-display");
    if(!input || !display) continue;
    const match=/^(\d{4})-(\d{2})-(\d{2})$/.exec(input.value);
    display.textContent=match ? `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日` : "";
    input.parentElement.classList.toggle("has-date",!!match);
  }
}
document.addEventListener("input",e=>{if(e.target?.matches?.("#assignmentSearchStart,#assignmentSearchEnd"))syncAssignmentDateDisplays()});
document.addEventListener("change",e=>{if(e.target?.matches?.("#assignmentSearchStart,#assignmentSearchEnd"))syncAssignmentDateDisplays()});
document.addEventListener("click",e=>{if(e.target?.closest?.("#clearAssignmentKeyword"))queueMicrotask(syncAssignmentDateDisplays)});
syncAssignmentDateDisplays();

// v2.95: Detect updates originating from another open tab of this same origin.
window.addEventListener("storage",e=>{
  if(e.key===STORAGE_KEY && e.newValue!==__knownStoreRaw){
    __storageWriteBlocked=true;
    showDataStorageWarning();
  }
});
if(__storageLoadUnsafe)showDataStorageWarning();

// v2.104: 作業訂正圖卡匯出。每位學生一張卡，A4 一頁 4 張；可依小組排序。
// v2.105: 改為每張卡列出該生自己需要處理的作業（每人最多 N 項）；作業清單改為可排除的篩選。
// 只讀取班級資料，不呼叫 ensureRecord / normalizeAssignmentGroups，也不寫入任何儲存空間；選項只保留在本次開啟期間。
const CORRECTION_CARD_MAX_ITEMS=12;
let correctionCardOptions={max:5,order:"oldest",includeMissing:true,showNote:true,signature:false,grouping:"none",newPagePerGroup:true,excluded:[],groupIds:null};
function correctionCardStatuses(){return correctionCardOptions.includeMissing?["correction","missing"]:["correction"];}
// 每個作業目前有幾位學生需要列出（只算名單中存在的學生）
function correctionCardAssignments(){
  const statuses=new Set(correctionCardStatuses()),students=new Set((data.students||[]).map(s=>String(s.id))),counts=new Map();
  for(const r of data.records||[]){
    if(!statuses.has(r.status)||!students.has(String(r.studentId)))continue;
    const k=String(r.assignmentId);counts.set(k,(counts.get(k)||0)+1);
  }
  return (data.assignments||[]).filter(a=>counts.has(String(a.id))).map(a=>({a,count:counts.get(String(a.id))}))
    .sort((x,y)=>String(y.a.date||"").localeCompare(String(x.a.date||""))||String(x.a.title||"").localeCompare(String(y.a.title||""),"zh-Hant"));
}
// 分組來源：作業小組或課堂小組；不修改原資料，學生只歸入第一個包含他的小組
function correctionCardGroupList(kind){
  const source=kind==="assignment"?data.assignmentGroups:kind==="class"?data.groups:null;
  if(!Array.isArray(source))return [];
  const valid=new Set((data.students||[]).map(s=>String(s.id))),seen=new Set();
  return source.map((g,i)=>({id:String(g?.id??`g${i}`),name:String(g?.name||`第 ${i+1} 組`),
    studentIds:(Array.isArray(g?.studentIds)?g.studentIds:[]).map(String).filter(id=>valid.has(id)&&!seen.has(id)&&seen.add(id))}));
}
function correctionCardAvailableGroupings(){
  const list=[{value:"none",label:"依座號（不分組）"}];
  if(correctionCardGroupList("assignment").some(g=>g.studentIds.length))list.push({value:"assignment",label:"依作業小組"});
  if(correctionCardGroupList("class").some(g=>g.studentIds.length))list.push({value:"class",label:"依課堂小組"});
  return list;
}
function openCorrectionCardExport(){
  if(!data||!Array.isArray(data.students)||!data.students.length){toast("尚未建立學生名單");return;}
  const o=correctionCardOptions;
  if(!correctionCardAvailableGroupings().some(g=>g.value===o.grouping))o.grouping="none";
  showModal("匯出作業訂正圖卡",`<div class="modal-form correction-card-export">
    <div class="notice-box">每位學生一張圖卡，列出<strong>這位學生自己</strong>需要處理的作業；按「下載 PDF」會直接存成 A4 直式的 PDF 檔（一頁 4 張，沿虛線裁切），可自行列印。超過每人上限時，卡上會註明另有幾項未列出；沒有需要處理項目的學生不會產生圖卡。匯出不會修改班級資料。</div>
    <div class="correction-card-options">
      <label><span>每人最多列出幾項</span><input id="ccMax" type="number" min="1" max="${CORRECTION_CARD_MAX_ITEMS}" value="${o.max}" inputmode="numeric"></label>
      <label><span>超過上限時優先列出</span><select id="ccOrder"><option value="oldest" ${o.order==="oldest"?"selected":""}>較早的作業</option><option value="newest" ${o.order==="newest"?"selected":""}>較新的作業</option></select></label>
      <label><span>排列方式</span><select id="ccGrouping">${correctionCardAvailableGroupings().map(g=>`<option value="${g.value}" ${g.value===o.grouping?"selected":""}>${g.label}</option>`).join("")}</select></label>
    </div>
    <div class="correction-card-checks">
      <label><input type="checkbox" id="ccIncludeMissing" ${o.includeMissing?"checked":""}> 列出缺交</label>
      <label><input type="checkbox" id="ccShowNote" ${o.showNote?"checked":""}> 顯示作業備註</label>
      <label><input type="checkbox" id="ccSignature" ${o.signature?"checked":""}> 加上家長簽名欄</label>
    </div>
    <div id="ccGroupBox"></div>
    <div class="correction-card-list-head"><strong>包含的作業</strong><span id="ccSelectedInfo"></span></div>
    <div class="item-sub">預設全部包含；取消勾選的作業不會出現在任何人的圖卡上。</div>
    <div class="correction-card-quick">
      <button type="button" class="secondary" data-cc-quick="all">全選</button>
      <button type="button" class="secondary" data-cc-quick="clear">全部取消</button>
    </div>
    <div id="ccAssignmentList" class="correction-card-assignment-list"></div>
    <div id="ccPreviewInfo" class="item-sub"></div>
    <div class="modal-actions"><button type="button" class="secondary" onclick="closeModal()">取消</button><button type="button" class="primary" id="ccExportBtn">下載 PDF</button></div>
  </div>`);
  const root=document.querySelector(".correction-card-export");
  root.addEventListener("change",correctionCardOnChange);
  root.addEventListener("click",correctionCardOnClick);
  correctionCardRenderLists(false);
}
function correctionCardClampMax(v){const n=Math.floor(Number(v));return Number.isFinite(n)?Math.max(1,Math.min(CORRECTION_CARD_MAX_ITEMS,n)):5;}
function correctionCardRenderLists(){
  const o=correctionCardOptions,items=correctionCardAssignments(),ids=items.map(x=>String(x.a.id));
  if(!Array.isArray(o.excluded))o.excluded=[];
  const excluded=new Set(o.excluded),included=ids.filter(id=>!excluded.has(id)).length;
  const list=document.getElementById("ccAssignmentList");
  list.innerHTML=items.length?items.map(({a,count})=>{const id=String(a.id),on=!excluded.has(id);
    return `<label class="correction-card-assignment ${on?"selected":""}"><input type="checkbox" data-cc-assignment="${escapeAttr(id)}" ${on?"checked":""}><span class="cc-title">${escapeHtml(a.title||"未命名作業")}</span><span class="cc-date">${escapeHtml(formatDate(a.date||""))}</span><span class="cc-count">${count} 人</span></label>`}).join("")
    :`<div class="empty">目前沒有${o.includeMissing?"待訂正或缺交":"待訂正"}的作業。</div>`;
  document.getElementById("ccSelectedInfo").textContent=`包含 ${included} / ${items.length} 項`;
  const box=document.getElementById("ccGroupBox");
  if(o.grouping==="none"){box.innerHTML="";}
  else{
    const groups=correctionCardGroupList(o.grouping).filter(g=>g.studentIds.length);
    const all=[...groups.map(g=>g.id),"__ungrouped"];
    if(!Array.isArray(o.groupIds))o.groupIds=all;
    o.groupIds=o.groupIds.filter(id=>all.includes(id));
    box.innerHTML=`<div class="correction-card-groups"><div class="correction-card-list-head"><strong>要列印的小組</strong></div>
      <div class="correction-card-group-checks">${groups.map(g=>`<label><input type="checkbox" data-cc-group="${escapeAttr(g.id)}" ${o.groupIds.includes(g.id)?"checked":""}> ${escapeHtml(g.name)}</label>`).join("")}<label><input type="checkbox" data-cc-group="__ungrouped" ${o.groupIds.includes("__ungrouped")?"checked":""}> 未分組</label></div>
      <label class="correction-card-newpage"><input type="checkbox" id="ccNewPage" ${o.newPagePerGroup?"checked":""}> 每個小組從新的一頁開始（方便分組發放）</label></div>`;
  }
  const cards=correctionCardBuildCards();
  const pages=correctionCardPages(cards).length,over=cards.filter(c=>c.more).length;
  document.getElementById("ccPreviewInfo").textContent=cards.length?`將產生 ${cards.length} 張圖卡，共 ${pages} 頁 A4。${over?`其中 ${over} 位學生超過每人 ${o.max} 項，卡上會註明另有幾項。`:""}`:"目前的選擇沒有任何學生需要圖卡。";
  const btn=document.getElementById("ccExportBtn");if(btn)btn.disabled=!cards.length;
}
function correctionCardOnChange(e){
  const o=correctionCardOptions,t=e.target;
  if(t.id==="ccMax"){o.max=correctionCardClampMax(t.value);t.value=String(o.max);correctionCardRenderLists();return;}
  if(t.id==="ccOrder"){o.order=t.value==="newest"?"newest":"oldest";correctionCardRenderLists();return;}
  if(t.id==="ccGrouping"){o.grouping=t.value;o.groupIds=null;correctionCardRenderLists();return;}
  if(t.id==="ccIncludeMissing"){o.includeMissing=t.checked;correctionCardRenderLists();return;}
  if(t.id==="ccShowNote"){o.showNote=t.checked;return;}
  if(t.id==="ccSignature"){o.signature=t.checked;return;}
  if(t.id==="ccNewPage"){o.newPagePerGroup=t.checked;correctionCardRenderLists();return;}
  if(t.dataset.ccAssignment!==undefined){
    const id=t.dataset.ccAssignment;o.excluded=o.excluded.filter(x=>x!==id);if(!t.checked)o.excluded.push(id);
    correctionCardRenderLists();return;
  }
  if(t.dataset.ccGroup!==undefined){
    const id=t.dataset.ccGroup;o.groupIds=o.groupIds.filter(x=>x!==id);if(t.checked)o.groupIds.push(id);
    correctionCardRenderLists();
  }
}
function correctionCardOnClick(e){
  const q=e.target.closest?.("[data-cc-quick]");
  if(q){correctionCardOptions.excluded=q.dataset.ccQuick==="clear"?correctionCardAssignments().map(x=>String(x.a.id)):[];correctionCardRenderLists();return;}
  if(e.target.closest?.("#ccExportBtn"))exportCorrectionCards();
}
// 每位學生各自的圖卡：[{student, group, items:[{a, r}], total, more}]
// 先依「優先列出」取前 N 項，卡上再依日期由舊到新顯示
function correctionCardBuildCards(){
  const o=correctionCardOptions,statuses=new Set(correctionCardStatuses()),excluded=new Set((o.excluded||[]).map(String));
  const byDate=(x,y)=>String(x.a.date||"").localeCompare(String(y.a.date||""))||String(x.a.title||"").localeCompare(String(y.a.title||""),"zh-Hant");
  const assignmentById=new Map((data.assignments||[]).filter(a=>!excluded.has(String(a.id))).map(a=>[String(a.id),a]));
  const itemsByStudent=new Map();
  for(const r of data.records||[]){
    if(!statuses.has(r.status))continue;
    const a=assignmentById.get(String(r.assignmentId));if(!a)continue;
    const k=String(r.studentId);if(!itemsByStudent.has(k))itemsByStudent.set(k,[]);
    if(!itemsByStudent.get(k).some(x=>x.a===a))itemsByStudent.get(k).push({a,r});
  }
  const students=[...(data.students||[])].sort((a,b)=>(Number(a.number)||0)-(Number(b.number)||0));
  const cardFor=(s,group)=>{
    const all=(itemsByStudent.get(String(s.id))||[]).slice().sort(byDate);
    if(!all.length)return null;
    const picked=(o.order==="newest"?all.slice(-o.max):all.slice(0,o.max)).sort(byDate);
    return {student:s,group,items:picked,total:all.length,more:all.length-picked.length};
  };
  if(o.grouping==="none")return students.map(s=>cardFor(s,null)).filter(Boolean);
  const groups=correctionCardGroupList(o.grouping).filter(g=>g.studentIds.length),inGroup=new Set(groups.flatMap(g=>g.studentIds)),cards=[];
  for(const g of groups){
    if(!o.groupIds.includes(g.id))continue;
    const ids=new Set(g.studentIds);
    students.filter(s=>ids.has(String(s.id))).forEach(s=>{const c=cardFor(s,{id:g.id,name:g.name});if(c)cards.push(c);});
  }
  if(o.groupIds.includes("__ungrouped"))students.filter(s=>!inGroup.has(String(s.id))).forEach(s=>{const c=cardFor(s,{id:"__ungrouped",name:"未分組"});if(c)cards.push(c);});
  return cards;
}
// 每頁 4 張；若「每組新頁」，換組時從新的一頁開始
function correctionCardPages(cards){
  const pages=[];let cur=[],lastGroup;
  for(const c of cards){
    const g=c.group?.id;
    if(cur.length===4||(correctionCardOptions.newPagePerGroup&&correctionCardOptions.grouping!=="none"&&cur.length&&g!==lastGroup)){pages.push(cur);cur=[];}
    cur.push(c);lastGroup=g;
  }
  if(cur.length)pages.push(cur);
  return pages;
}
// v2.107: 直接下載 PDF（不開列印畫面）。每頁 A4 以 canvas 畫出後轉成 JPEG，再組成 PDF 檔；不使用外部套件。
// 版面：A4 直式、邊界 8 mm、2 × 2 張圖卡（每張 97 × 140.5 mm），卡與卡之間為虛線裁切線。
const CC_PX=8;                      // 每公釐的像素數（約 203 dpi）
const CC_FONT='"PingFang TC","Heiti TC","Noto Sans TC","Noto Sans CJK TC","Microsoft JhengHei","WenQuanYi Zen Hei",sans-serif';
const CC_PT=0.3528;                 // 1 pt = 0.3528 mm
// 依項目數由寬鬆到緊密的字級（pt）與列距（mm）；放不下時改用下一級
const CC_LEVELS=[
  {title:11.5,note:8.5,date:8.5,pad:2.2,lines:2,note1:true},
  {title:10.5,note:8,date:8,pad:1.6,lines:2,note1:true},
  {title:9.5,note:8,date:8,pad:1.0,lines:1,note1:false},
  {title:8.5,note:7.5,date:7.5,pad:0.6,lines:1,note1:false}
];
function ccFont(pt,bold){return `${bold?"700 ":""}${(pt*CC_PT*CC_PX).toFixed(2)}px ${CC_FONT}`;}
function ccMm(v){return v*CC_PX;}
function ccWidth(ctx,text){return ctx.measureText(text).width;}
function ccEllipsis(ctx,text,maxW){
  text=String(text);if(ccWidth(ctx,text)<=maxW)return text;
  const chars=[...text];while(chars.length&&ccWidth(ctx,chars.join("")+"…")>maxW)chars.pop();
  return chars.join("")+"…";
}
// 逐字換行（中文沒有空白可斷），最多 maxLines 行，超過的最後一行加「…」
function ccWrap(ctx,text,maxW,maxLines){
  const lines=[];let cur="";
  for(const ch of [...String(text)]){
    if(cur&&ccWidth(ctx,cur+ch)>maxW){lines.push(cur);cur=ch;if(lines.length===maxLines)break;}
    else cur+=ch;
  }
  if(lines.length<maxLines){if(cur)lines.push(cur);return lines;}
  const used=lines.join("").length;
  if(used<[...String(text)].length)lines[maxLines-1]=ccEllipsis(ctx,lines[maxLines-1]+"…",maxW);
  return lines.slice(0,maxLines);
}
function ccRoundRect(ctx,x,y,w,h,r){ctx.beginPath();ctx.moveTo(x+r,y);ctx.arcTo(x+w,y,x+w,y+h,r);ctx.arcTo(x+w,y+h,x,y+h,r);ctx.arcTo(x,y+h,x,y,r);ctx.arcTo(x,y,x+w,y,r);ctx.closePath();}
// 畫一張圖卡；dry=true 時只計算是否放得下。回傳 {fits, level}
function ccDrawCard(ctx,c,x,y,w,h,dry){
  const o=correctionCardOptions,className=String(data.class?.name||""),today=formatDate(localDateString());
  const pad=6,left=x+pad,right=x+w-pad,innerW=w-pad*2;
  const statusLabel={correction:"待訂正",missing:"缺交"};
  // 頁尾高度（由下往上：日期列、另有幾項、簽名欄）
  const footH=8.5*CC_PT*1.3, moreH=c.more?9*CC_PT*1.3+1.5:0, signH=o.signature?8:0, footerH=2+signH+moreH+footH;
  const headH=13*CC_PT*1.25+2, studentTop=y+pad+headH+0.5+3, studentH=20*CC_PT*1.15;
  const itemsTop=studentTop+studentH+2, itemsBottom=y+h-5-footerH;
  let level=0,rows=null;
  const layoutRows=L=>{
    ctx.font=ccFont(L.date,false);const dateW=Math.max(...c.items.map(({a})=>ccWidth(ctx,formatDate(a.date||""))),0)/CC_PX;
    ctx.font=ccFont(8,true);const stW=o.includeMissing?ccWidth(ctx,"待訂正")/CC_PX+2.4:0;
    const titleW=innerW-4.5-2.5-2.5-dateW-(stW?2.5+stW:0);
    return c.items.map(({a,r})=>{
      ctx.font=ccFont(L.title,true);const lines=ccWrap(ctx,a.title||"未命名作業",ccMm(titleW),L.lines);
      const note=L.note1&&o.showNote&&r.note?String(r.note):"";
      const textH=lines.length*L.title*CC_PT*1.3+(note?L.note*CC_PT*1.3:0);
      return {a,r,lines,note,titleW,dateW,stW,h:L.pad*2+Math.max(textH,4.5+0.4)};
    });
  };
  for(;level<CC_LEVELS.length;level++){
    rows=layoutRows(CC_LEVELS[level]);
    if(itemsTop+rows.reduce((s,r)=>s+r.h,0)<=itemsBottom)break;
  }
  const fits=level<CC_LEVELS.length;if(!fits)level=CC_LEVELS.length-1;
  if(dry)return {fits,level};
  const L=CC_LEVELS[level];
  ctx.save();ctx.beginPath();ctx.rect(ccMm(x),ccMm(y),ccMm(w),ccMm(h));ctx.clip();
  ctx.textBaseline="top";
  // 標題列
  ctx.fillStyle="#1d2939";ctx.font=ccFont(13,true);ctx.fillText("作業訂正單",ccMm(left),ccMm(y+pad));
  const kindW=ccWidth(ctx,"作業訂正單")/CC_PX;
  ctx.font=ccFont(9,false);ctx.fillStyle="#475467";ctx.textAlign="right";
  const meta=ccEllipsis(ctx,`${className}${c.group?` · ${c.group.name}`:""}`,ccMm(innerW-kindW-3));
  ctx.fillText(meta,ccMm(right),ccMm(y+pad+(13-9)*CC_PT*0.9));ctx.textAlign="left";
  ctx.fillStyle="#1d2939";ctx.fillRect(ccMm(left),ccMm(y+pad+headH),ccMm(innerW),ccMm(0.5));
  // 座號、姓名、項數
  const no=String(c.student.number??"").padStart(2,"0");
  ctx.font=ccFont(20,true);ctx.fillStyle="#6C63FF";ctx.fillText(no,ccMm(left),ccMm(studentTop));
  const noW=ccWidth(ctx,no)/CC_PX;
  ctx.font=ccFont(9,false);const total=c.more?`共 ${c.total} 項，列出 ${c.items.length} 項`:`共 ${c.items.length} 項`;const totalW=ccWidth(ctx,total)/CC_PX;
  ctx.fillStyle="#475467";ctx.textAlign="right";ctx.fillText(total,ccMm(right),ccMm(studentTop+(20-9)*CC_PT*0.85));ctx.textAlign="left";
  ctx.font=ccFont(18,true);ctx.fillStyle="#1d2939";
  ctx.fillText(ccEllipsis(ctx,c.student.name||"",ccMm(innerW-noW-3-totalW-3)),ccMm(left+noW+3),ccMm(studentTop+(20-18)*CC_PT*0.6));
  // 作業清單
  let ry=itemsTop;
  for(const row of rows){
    const ty=ry+L.pad;
    ctx.strokeStyle="#344054";ctx.lineWidth=ccMm(0.4);ccRoundRect(ctx,ccMm(left),ccMm(ty+0.4),ccMm(4.5),ccMm(4.5),ccMm(0.8));ctx.stroke();
    ctx.fillStyle="#1d2939";ctx.font=ccFont(L.title,true);
    row.lines.forEach((ln,i)=>ctx.fillText(ln,ccMm(left+7),ccMm(ty+i*L.title*CC_PT*1.3)));
    if(row.note){ctx.font=ccFont(L.note,false);ctx.fillStyle="#475467";ctx.fillText(ccEllipsis(ctx,row.note,ccMm(row.titleW)),ccMm(left+7),ccMm(ty+row.lines.length*L.title*CC_PT*1.3));}
    let rx=right;
    if(row.stW){
      const missing=row.r.status==="missing";rx-=row.stW;
      ctx.fillStyle=missing?"#fee4e2":"#fef0c7";ccRoundRect(ctx,ccMm(rx),ccMm(ty+0.2),ccMm(row.stW),ccMm(8*CC_PT*1.35),ccMm(1));ctx.fill();
      ctx.fillStyle=missing?"#b42318":"#93370d";ctx.font=ccFont(8,true);ctx.textAlign="center";
      ctx.fillText(statusLabel[row.r.status]||"",ccMm(rx+row.stW/2),ccMm(ty+0.2+8*CC_PT*0.15));ctx.textAlign="left";rx-=2.5;
    }
    ctx.font=ccFont(L.date,false);ctx.fillStyle="#667085";ctx.textAlign="right";ctx.fillText(formatDate(row.a.date||""),ccMm(rx),ccMm(ty+0.5));ctx.textAlign="left";
    ry+=row.h;
    ctx.fillStyle="#e4e7ec";ctx.fillRect(ccMm(left),ccMm(ry-0.2),ccMm(innerW),ccMm(0.2));
  }
  // 頁尾
  let fy=y+h-5-footH;
  ctx.font=ccFont(8.5,false);ctx.fillStyle="#475467";ctx.fillText("完成後打勾，交給老師",ccMm(left),ccMm(fy));
  ctx.textAlign="right";ctx.fillText(today,ccMm(right),ccMm(fy));ctx.textAlign="left";
  if(c.more){fy-=moreH;ctx.font=ccFont(9,true);ctx.fillStyle="#b42318";ctx.fillText(`另有 ${c.more} 項未列出，請向老師確認`,ccMm(left),ccMm(fy));}
  if(o.signature){
    fy-=signH;ctx.font=ccFont(10,false);ctx.fillStyle="#1d2939";ctx.fillText("家長簽名：",ccMm(left),ccMm(fy+1.5));
    const lw=ccWidth(ctx,"家長簽名：")/CC_PX;ctx.fillStyle="#344054";ctx.fillRect(ccMm(left+lw+1),ccMm(fy+6),ccMm(innerW-lw-1),ccMm(0.3));
  }
  ctx.restore();
  return {fits,level};
}
const CC_PAGE={w:210,h:297,margin:8};
// 畫一頁 A4（最多 4 張卡），回傳 canvas
function ccDrawPage(cards){
  const canvas=document.createElement("canvas");canvas.width=ccMm(CC_PAGE.w);canvas.height=ccMm(CC_PAGE.h);
  const ctx=canvas.getContext("2d");ctx.fillStyle="#fff";ctx.fillRect(0,0,canvas.width,canvas.height);
  const m=CC_PAGE.margin,cw=(CC_PAGE.w-m*2)/2,ch=(CC_PAGE.h-m*2)/2;
  cards.forEach((c,i)=>ccDrawCard(ctx,c,m+(i%2)*cw,m+Math.floor(i/2)*ch,cw,ch,false));
  // 裁切虛線
  ctx.strokeStyle="#98a2b3";ctx.lineWidth=ccMm(0.3);ctx.setLineDash([ccMm(1.5),ccMm(1.2)]);
  ctx.beginPath();ctx.moveTo(ccMm(m+cw),ccMm(m));ctx.lineTo(ccMm(m+cw),ccMm(CC_PAGE.h-m));ctx.moveTo(ccMm(m),ccMm(m+ch));ctx.lineTo(ccMm(CC_PAGE.w-m),ccMm(m+ch));ctx.stroke();
  return canvas;
}
// 每張卡是否放得下（供測試與檢查使用）
function correctionCardFitReport(cards){
  const ctx=document.createElement("canvas").getContext("2d"),m=CC_PAGE.margin,cw=(CC_PAGE.w-m*2)/2,ch=(CC_PAGE.h-m*2)/2;
  return cards.map(c=>({no:String(c.student.number??""),...ccDrawCard(ctx,c,0,0,cw,ch,true)}));
}
// 以 JPEG 頁面組成 PDF（每頁一張全頁圖片）
function ccBuildPdf(jpegs){
  const enc=new TextEncoder(),parts=[],offsets=[];let length=0;
  const push=x=>{const b=typeof x==="string"?enc.encode(x):x;parts.push(b);length+=b.length;};
  const obj=(n,body)=>{offsets[n]=length;push(`${n} 0 obj\n`);body();push("\nendobj\n");};
  const W=595.28,H=841.89,n=jpegs.length,pageIds=jpegs.map((_,i)=>3+i*3);
  push("%PDF-1.4\n");
  obj(1,()=>push("<< /Type /Catalog /Pages 2 0 R >>"));
  obj(2,()=>push(`<< /Type /Pages /Count ${n} /Kids [${pageIds.map(id=>`${id} 0 R`).join(" ")}] >>`));
  jpegs.forEach((j,i)=>{
    const p=3+i*3,content=`q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
    obj(p,()=>push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 ${p+2} 0 R >> >> /Contents ${p+1} 0 R >>`));
    obj(p+1,()=>{push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);});
    obj(p+2,()=>{push(`<< /Type /XObject /Subtype /Image /Width ${j.width} /Height ${j.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${j.bytes.length} >>\nstream\n`);push(j.bytes);push("\nendstream");});
  });
  const xref=length,count=3+n*3;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for(let i=1;i<count;i++)push(`${String(offsets[i]).padStart(10,"0")} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts,{type:"application/pdf"});
}
function ccCanvasJpeg(canvas){
  const b64=canvas.toDataURL("image/jpeg",0.92).split(",")[1],bin=atob(b64),bytes=new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);
  return {width:canvas.width,height:canvas.height,bytes};
}
function correctionCardPdfFilename(){
  return `作業訂正圖卡-${String(data.class?.name||"班級").replace(/[\\/:*?"<>|\u0000-\u001f]/g,"_").slice(0,40)}-${localDateString()}.pdf`;
}
function exportCorrectionCards(){
  const cards=correctionCardBuildCards();
  if(!cards.length){toast("目前的選擇沒有任何學生需要圖卡");return;}
  try{
    const pages=correctionCardPages(cards);
    const blob=ccBuildPdf(pages.map(p=>ccCanvasJpeg(ccDrawPage(p))));
    const url=URL.createObjectURL(blob),link=document.createElement("a");
    link.href=url;link.download=correctionCardPdfFilename();
    document.body.appendChild(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),60000);
    toast(`已下載 PDF：${cards.length} 張圖卡，共 ${pages.length} 頁 A4`);
  }catch(error){console.error("訂正圖卡 PDF 產生失敗",error);alert(`PDF 產生失敗：${error.message||error}`);}
}
document.getElementById("correctionCardBtn")?.addEventListener("click",openCorrectionCardExport);
