import { auth, db, getVentasUser, puedeVerGeneral } from "./firebase-init.js";
import { crearInscripcionesManager } from "./inscripciones-manager.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.7.3/firebase-auth.js";
import { collection, doc, query, where, getDocsFromServer, getDocFromServer } from "https://www.gstatic.com/firebasejs/11.7.3/firebase-firestore.js";
import { getStorage, ref, listAll, getMetadata, getBlob } from "https://www.gstatic.com/firebasejs/11.7.3/firebase-storage.js";
import { texto, clave, COLECCION, LIMITE_PDF, resolverOperativo, evaluar } from "./asistencia-medica-manager.js";

const $ = id => document.getElementById(id);
const storage = getStorage(auth.app);
const MAX_EXPORT = 150 * 1024 * 1024; // Tamaño de PDFs de entrada; limitar memoria del navegador.
const CONCURRENCIA = 4;
const ANO_ACTUAL = Number(new Intl.DateTimeFormat("es-CL",{year:"numeric",timeZone:"America/Santiago"}).format(new Date()));
const s = { uid:"", manager:null, rows:[], selection:new Set(), epoch:0, loading:false, exporting:false, indice:new Map(), hoteles:new Map(), asignaciones:new Map(), coordinadores:new Map(), editor:null, docsRow:null, avisos:[], complete:false };
const filtros = ["destino","hotel","coordinador","vendedor","compania","estado","desde","hasta","buscar"];
const opciones = ["destino","hotel","coordinador","vendedor","compania"];
const unique = xs => [...new Set(xs.map(texto).filter(Boolean))];
const array = x => Array.isArray(x) ? x : x == null ? [] : [x];
const compare = (a,b) => texto(a).localeCompare(texto(b),"es",{numeric:true,sensitivity:"base"});
const errorText = e => texto(e?.message || e || "Error desconocido");
const fmt = n => n == null ? "—" : Number(n).toLocaleString("es-CL");
function el(tag, value, cls) { const x=document.createElement(tag); if(value!=null)x.textContent=value; if(cls)x.className=cls; return x; }
function status(t, error=false) { $("status").textContent=t; $("status").classList.toggle("error",error); }
function button(value, handler, cls="link") { const b=el("button",value,cls); b.type="button"; b.addEventListener("click",handler); return b; }
function tag(t, cls="") { return el("span",t,"tag "+cls); }
function add(td, val, cls) { td.append(el("span",val,cls)); }
function day(v) {
  if (!v) return "";
  if(typeof v==="string"){
    const iso=v.match(/^(\d{4}-\d{2}-\d{2})(?:$|T| )/); if(iso)return iso[1];
    const cl=v.match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/); if(cl)return cl[3]+"-"+cl[2]+"-"+cl[1];
  }
  const d=typeof v.toDate==="function"?v.toDate():v instanceof Date?v:null;
  if(!d||isNaN(d))return "";
  const parts=Object.fromEntries(new Intl.DateTimeFormat("en-CA",{timeZone:"America/Santiago",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(d).map(p=>[p.type,p.value]));
  return parts.year+"-"+parts.month+"-"+parts.day;
}
const dmy = v => v ? v.split("-").reverse().join("-") : "—";
function active(epoch,uid=s.uid){return s.epoch===epoch && !!uid && auth.currentUser?.uid===uid;}
function check(epoch,uid){if(!active(epoch,uid))throw new Error("La sesión o la revisión cambió.");}
async function pool(items,limit,worker){
  let cursor=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(cursor<items.length){const i=cursor++;await worker(items[i],i);}}));
}
function toMap(snap){return new Map(snap.docs.map(x=>[x.id,{...x.data(),id:x.id}]));}
async function byYear(name,ano){
  const c=collection(db,name);
  const snaps=await Promise.all([ano,String(ano)].map(v=>getDocsFromServer(query(c,where("anoViaje","==",v)))));
  return new Map(snaps.flatMap(x=>[...toMap(x)]));
}
function coordNames(g){
  const ids=unique([g.coordinadorId,...array(g.coordinadorIds),...array(g.coordinadoresIds),...array(g.coordinadoresEmails)]);
  const getName=x=>{
    if(!x)return "";
    if(typeof x==="object")return texto(x.nombreCompleto || [x.nombre,x.apellido||x.apellidos].filter(Boolean).join(" ") || x.email||x.id);
    const c=s.coordinadores.get(texto(x))||s.coordinadores.get(texto(x).toLowerCase());
    return c?getName(c):texto(x);
  };
  const direct=array(g.coordinadores).filter(x=>x?.visibleEnPortal!==false);
  const nombres=unique([...ids.map(getName),...direct.map(x=>typeof x==="object"&& (x.id||x.coordinadorId)?getName(s.coordinadores.get(texto(x.id||x.coordinadorId))||x):getName(x)),getName(g.coordinadorNombre),getName(g.nombreCoordinador),getName(g.coordinador)]);
  return nombres;
}
function enrich(row,grupos){
  row.destinos=unique([row.base.destinoPrincipal||row.base.destino,...grupos.map(g=>g.destino)]).map(x=>x.toUpperCase());
  // Los itinerarios mixtos también son encontrables por Bariloche.
  if(row.destinos.some(x=>clave(x).includes("bariloche")))row.destinos=unique([...row.destinos,"BARILOCHE"]);
  row.hoteles=unique(grupos.flatMap(g=>(s.asignaciones.get(g.id)||[]).map(a=>s.hoteles.get(texto(a.hotelId))?.nombre||a.nombreHotel||a.hotelNombre||a.hotelId)));
  row.coordinadores=unique(grupos.flatMap(coordNames));
  const starts=grupos.map(g=>day(g.fechaInicio)).filter(Boolean).sort();
  const ends=grupos.map(g=>day(g.fechaFin)).filter(Boolean).sort();
  row.inicio=starts[0]||day(row.base.fechaInicio);
  row.fin=ends.at(-1)||day(row.base.fechaFin)||row.inicio;
}
function rowFrom(id,base){
  const row={id,docId:texto(base.groupDocId||id),base,nombre:texto(base.aliasGrupo||base.nombreGrupo||[base.colegio,base.curso].filter(Boolean).join(" ")||id),negocio:texto(base.numeroNegocio||base.negocioId),vendedor:texto(base.vendedora||base.vendedoraCorreo),vendedorCorreo:texto(base.vendedoraCorreo).toLowerCase(),destinos:[],hoteles:[],coordinadores:[],inicio:"",fin:"",docs:null,eval:null,issue:"",docIssue:"",operativo:null,checking:true};
  enrich(row,[]);return row;
}
async function catalogos(operativos,epoch){
  s.hoteles=new Map();s.coordinadores=new Map();s.asignaciones=new Map();
  const results=await Promise.allSettled([
    getDocsFromServer(collection(db,"hoteles")),
    getDocsFromServer(collection(db,"coordinadores"))
  ]);
  check(epoch);
  if(results[0].status==="fulfilled")s.hoteles=toMap(results[0].value);else s.avisos.push("No se pudo leer catálogo de hoteles.");
  if(results[1].status==="fulfilled"){s.coordinadores=toMap(results[1].value);for(const c of [...s.coordinadores.values()])if(c.email)s.coordinadores.set(texto(c.email).toLowerCase(),c);}else s.avisos.push("No se pudo leer catálogo de coordinadores.");
  const ids=[...operativos.keys()];
  const chunks=[];for(let i=0;i<ids.length;i+=30)chunks.push(ids.slice(i,i+30));
  let failed=false;
  await pool(chunks,CONCURRENCIA,async chunk=>{
    if(!active(epoch))return;
    try{const snap=await getDocsFromServer(query(collection(db,"hotelAssignments"),where("grupoId","in",chunk)));
      if(!active(epoch))return;
      for(const x of snap.docs){const a=x.data(),gid=texto(a.grupoId);
        if(!s.asignaciones.has(gid))s.asignaciones.set(gid,[]);
        s.asignaciones.get(gid).push(a);
      }
    }catch(e){failed=true;console.warn("Hotel assignments",e.code);}
  });
  if(failed&&active(epoch))s.avisos.push("Algunas asignaciones de hotel no pudieron consultarse.");
}
async function listDocs(id){
  const folder=ref(storage,"ventas/asistencia-medica/"+id);
  const {items}=await listAll(folder);
  const out=[];
  await pool(items.filter(x=>/\.pdf$/i.test(x.name)),4,async referencia=>{
    const meta=await getMetadata(referencia);
    out.push({ref:referencia,path:referencia.fullPath,name:meta.customMetadata?.nombreOriginal||referencia.name,size:meta.size,created:meta.timeCreated});
  });
  return out.sort((a,b)=>compare(a.name,b.name)||compare(a.path,b.path));
}
async function inspect(row,epoch){
  const uid=s.uid;
  row.checking=true;row.issue="";row.docIssue="";row.eval=null;row.docs=null;row.operativo=null;
  let grupo,nomina,operativo;
  try{
    grupo=await s.manager.resolverGrupo(row.docId);check(epoch,uid);
    if(!grupo?.docId)throw new Error("No se pudo resolver la nómina.");
    operativo=resolverOperativo(grupo,s.indice);row.operativo=operativo;
    // Releer los registros operativos al verificar, incluyendo compañía.
    const snaps=await Promise.all(operativo.registros.map(g=>getDocFromServer(doc(db,"grupos",g.id))));
    check(epoch,uid);
    if(snaps.some(x=>!x.exists()))throw new Error("Grupo operativo eliminado o modificado.");
    operativo.registros=snaps.map(x=>({...x.data(),id:x.id}));
    if(operativo.registros.some(g=>texto(g.anoViaje)!==texto(grupo.data?.anoViaje)))throw new Error("El año del grupo operativo cambió.");
    enrich(row,operativo.registros);
    const results=await Promise.allSettled([
      s.manager.cargarNomina(grupo),
      getDocFromServer(doc(db,COLECCION,operativo.idAsistencia)),
      listDocs(operativo.idAsistencia)
    ]);
    check(epoch,uid);
    if(results[2].status==="fulfilled")row.docs=results[2].value;else row.docIssue="PDF no verificables: "+errorText(results[2].reason);
    if(results[0].status==="rejected")throw results[0].reason;
    if(results[1].status==="rejected")throw results[1].reason;
    nomina=results[0].value;
    row.eval=evaluar(grupo,nomina,operativo,results[1].value.data()||{});
  }catch(e){if(active(epoch,uid))row.issue=errorText(e);}
  finally{row.checking=false;}
}
function flags(r){
  const a=r.eval;
  const revision=!!(r.checking||r.issue||r.docIssue||!a||a.conflicto||r.docs===null);
  const sincompania=!!a&&!a.modalidad&&!a.conflicto;
  const codigo=!!a&&(a.conCodigo<a.total||a.grupalPendiente);
  const coord=!!a&&!a.coord;
  const pdf=r.docs!==null&&r.docs.length===0;
  const completo=!revision&&!sincompania&&!codigo&&!coord&&!pdf&&a.total>0;
  return {revision,sincompania,codigo,coord,pdf,completo,pendiente:!completo&&!revision};
}
function reasons(r){
  const f=flags(r),a=r.eval, xs=[];
  if(r.checking)return ["Verificando"];
  if(r.issue)xs.push(r.issue);
  if(r.docIssue)xs.push(r.docIssue);
  if(a?.conflicto)xs.push("Compañías / códigos incompatibles");
  if(f.sincompania)xs.push("Sin compañía");
  if(a&&a.total===0)xs.push("Nómina sin viajeros");
  if(f.codigo)xs.push(a.grupalPendiente?"Código grupal pendiente":(a.total-a.conCodigo)+" códigos pendientes");
  if(f.coord)xs.push("Código coordinador pendiente");
  if(f.pdf)xs.push("Sin PDF");
  if(a?.sinIdentificacion&&a.modalidad==="assist_card")xs.push(a.sinIdentificacion+" sin identificación única");
  return unique(xs);
}
function matches(r){
  const f=flags(r);
  const filters={destino:r.destinos,hotel:r.hoteles,coordinador:r.coordinadores,vendedor:[r.vendedor],compania:[r.eval?.compania]};
  for(const [id,values] of Object.entries(filters)){
    const val=$(id).value;if(!val)continue;
    if(val==="__sin__"){if(values.some(texto))return false;}
    else if(!values.some(x=>clave(x)===val))return false;
  }
  const desde=$("desde").value,hasta=$("hasta").value;
  if(desde&&hasta&&desde>hasta)return false;
  // El intervalo del viaje debe intersectar el intervalo elegido.
  if((desde||hasta)&&!r.inicio)return false;
  if(desde&&(r.fin||r.inicio)<desde)return false;
  if(hasta&&r.inicio>hasta)return false;
  if($("estado").value&&!f[$("estado").value])return false;
  const q=clave($("buscar").value);
  return !q||q.split(" ").every(x=>clave([r.nombre,r.id,r.docId,r.negocio,r.vendedor,r.vendedorCorreo,...r.destinos,...r.hoteles,...r.coordinadores].join(" ")).includes(x));
}
function visible(){return s.rows.filter(matches).sort((a,b)=>compare(a.inicio||"9999",b.inicio||"9999")||compare(a.nombre,b.nombre));}
function scope(){const rows=visible();const sel=rows.filter(r=>s.selection.has(r.id));return sel.length?sel:rows;}
function fillOptions(){
  const values={destino:s.rows.flatMap(r=>r.destinos),hotel:s.rows.flatMap(r=>r.hoteles),coordinador:s.rows.flatMap(r=>r.coordinadores),vendedor:s.rows.map(r=>r.vendedor),compania:s.rows.map(r=>r.eval?.compania)};
  for(const id of opciones){
    const select=$(id),prev=select.value;
    select.replaceChildren(new Option("Todos",""),new Option("Sin asignar / dato","__sin__"));
    const grouped=new Map();
    for(const x of unique(values[id]).sort(compare))if(!grouped.has(clave(x)))grouped.set(clave(x),x);
    for(const [v,x] of grouped)if(v)select.add(new Option(x,v));
    select.value=[...select.options].some(o=>o.value===prev)?prev:"";
  }
}
function renderKpis(rows){
  const checked=rows.filter(r=>r.eval&&!r.issue);
  const data=[["Grupos",rows.length],["Completos",rows.filter(r=>flags(r).completo).length],["Pendientes",rows.filter(r=>flags(r).pendiente).length],["Sin verificar",rows.filter(r=>flags(r).revision).length],["Viajeros verificados",checked.reduce((t,r)=>t+r.eval.total,0)],["Códigos pax pendientes",checked.reduce((t,r)=>t+(!r.eval.conflicto?r.eval.total-r.eval.conCodigo:0),0)],["Cod. coord. pendientes",checked.filter(r=>!r.eval.coord&&!r.eval.conflicto).length],["Grupos sin PDF",rows.filter(r=>flags(r).pdf).length]];
  $("kpis").replaceChildren(...data.map(([label,n])=>{const node=el("div",null,"kpi");node.append(el("small",label),el("strong",fmt(n)));return node;}));
}
function render(){
  const rows=visible(), body=$("filas");renderKpis(rows);const fragment=document.createDocumentFragment();
  for(const r of rows){
    const tr=el("tr"), f=flags(r), a=r.eval;
    const cells=Array.from({length:12},()=>tr.insertCell());
    const cb=el("input");cb.type="checkbox";cb.checked=s.selection.has(r.id);cb.disabled=s.loading||s.exporting;cb.setAttribute("aria-label","Seleccionar "+r.nombre);cb.onchange=()=>{cb.checked?s.selection.add(r.id):s.selection.delete(r.id);updateActions();};cells[0].append(cb);
    cells[1].append(el("strong",r.nombre),el("span","Negocio "+(r.negocio||"—")+" · ID "+r.docId,"small"));
    add(cells[2],dmy(r.inicio)+" – "+dmy(r.fin));add(cells[2],r.destinos.join(" / ")||"—","small");
    cells[3].textContent=r.hoteles.join(" / ")||"—";cells[4].textContent=r.coordinadores.join(" / ")||"—";cells[5].textContent=r.vendedor||"—";cells[6].textContent=a?.compania||"—";
    cells[7].append(tag(a?fmt(a.conCodigo)+"/"+fmt(a.total):"—",!a||a.conflicto?"":f.codigo?"warn":"ok"));
    if(a?.grupalPendiente)add(cells[7],"Falta código grupal","small");
    cells[8].append(tag(!a||a.conflicto?"—":a.coord?"Sí":"Pendiente",!a||a.conflicto?"":a.coord?"ok":"warn"));
    const dbtn=button(r.docs===null?"No verificado":String(r.docs.length)+" PDF",()=>openDocs(r));dbtn.disabled=!r.operativo||s.loading||s.exporting;cells[9].append(dbtn);
    cells[10].append(tag(f.completo?"Completo":f.revision?"Revisar":"Pendiente",f.completo?"ok":"warn"));
    if(!f.completo)add(cells[10],reasons(r).join(" · "),"small");
    const edit=button("Gestionar",()=>openEditor(r));edit.disabled=s.loading||s.exporting;cells[11].append(edit);
    fragment.append(tr);
  }
  if(!rows.length){const tr=el("tr"),td=tr.insertCell();td.colSpan=12;td.textContent=s.loading?"Consultando grupos…":"No hay grupos que coincidan.";fragment.append(tr);}
  body.replaceChildren(fragment);updateActions();
}
function updateActions(){
  const rows=visible(), n=rows.filter(r=>s.selection.has(r.id)).length, count=scope().length;
  $("seleccion").textContent=n?n+" seleccionados de "+rows.length:"Exportar "+rows.length+" grupos filtrados";
  $("todo").checked=!!rows.length&&n===rows.length;$("todo").indeterminate=n>0&&n<rows.length;
  $("todo").disabled=s.loading||s.exporting||!rows.length;
  for(const id of ["excel","zip","pdf"])$(id).disabled=s.loading||s.exporting||!s.complete||!count;
  for(const id of ["ano","actualizar","limpiar",...filtros,"separadores"])$(id).disabled=s.exporting|| (id==="actualizar"&&s.loading);
}
function resetFilters(){for(const id of filtros)$(id).value="";s.selection.clear();render();}
function progress(done,total){const p=$("avance");p.hidden=false;p.max=Math.max(total,1);p.value=done;}
async function load(){
  if(!s.uid||s.exporting)return;
  const epoch=++s.epoch,uid=s.uid,ano=Number($("ano").value);
  s.loading=true;s.complete=false;s.rows=[];s.selection.clear();s.avisos=[];s.indice=new Map();fillOptions();render();status("Consultando grupos y asignaciones…");progress(0,1);
  try{
    const [sales,ops]=await Promise.all([byYear("ventas_grupos_resumen",ano),byYear("grupos",ano)]);check(epoch,uid);
    for(const g of ops.values()){const key=texto(g.numeroNegocio);if(!s.indice.has(key))s.indice.set(key,[]);s.indice.get(key).push(g);}
    // Una fila por documento de nómina, no por nombre de colegio.
    s.rows=[...sales].filter(([,g])=>clave(g.estado||g.estadoComercial)==="ganada").map(([id,g])=>rowFrom(id,g));
    await catalogos(ops,epoch);check(epoch,uid);
    for(const r of s.rows){const candidates=s.indice.get(r.negocio)||r.negocio.split("-").flatMap(n=>s.indice.get(texto(n))||[]);enrich(r,candidates);}
    fillOptions();render();
    let finished=0;
    await pool(s.rows,CONCURRENCIA,async r=>{
      if(!active(epoch,uid))return;
      await inspect(r,epoch);
      if(!active(epoch,uid))return;
      finished++;progress(finished,s.rows.length);status("Verificando "+finished+" de "+s.rows.length+" grupos…");
      if(finished%8===0||finished===s.rows.length){fillOptions();render();}
    });
    check(epoch,uid);
    // Avisar coincidencias repetidas: se exportan sus documentos una sola vez.
    const counts=new Map();for(const r of s.rows)if(r.operativo){const id=r.operativo.idAsistencia;counts.set(id,(counts.get(id)||0)+1);}
    const dup=s.rows.filter(r=>r.operativo&&counts.get(r.operativo.idAsistencia)>1);
    if(dup.length)s.avisos.push(dup.length+" filas comparten registro de asistencia; los PDFs se deduplican al exportar.");
    s.complete=true;fillOptions();$("fechaRevision").textContent="Última revisión: "+new Date().toLocaleString("es-CL",{timeZone:"America/Santiago"});
    status("Revisión finalizada. "+s.avisos.join(" "));
  }catch(e){if(active(epoch,uid))status("No se completó la revisión: "+errorText(e),true);}
  finally{if(active(epoch,uid)){s.loading=false;$("avance").hidden=true;render();}}
}
function editorUrl(r){return "./gestion-asistencia.html?id="+encodeURIComponent(r.docId);}
function openEditor(r){
  if(!auth.currentUser||s.loading||s.exporting)return;
  if($("docs").open)$("docs").close();
  s.editor=r;$("detalleTitulo").textContent=r.nombre;$("abrirPantalla").href=editorUrl(r);$("editor").src=editorUrl(r);$("detalle").showModal();
}
async function editorClosed(){
  $("editor").src="about:blank";const r=s.editor;s.editor=null;
  if(!r||!s.uid)return;
  const epoch=s.epoch;s.loading=true;render();status("Actualizando "+r.nombre+"…");
  try{await inspect(r,epoch);if(active(epoch))status("Grupo actualizado.");}
  finally{if(active(epoch)){s.loading=false;fillOptions();render();}}
}
async function openBlob(d){
  const uid=s.uid;
  const w=window.open("about:blank","_blank");
  if(!w){$("docsEstado").textContent="Permite las ventanas emergentes.";return;}
  w.opener=null;w.document.body.textContent="Cargando PDF…";
  try{const blob=await getBlob(d.ref,LIMITE_PDF);if(auth.currentUser?.uid!==uid||w.closed){w.close();return;}
    const url=URL.createObjectURL(new Blob([blob],{type:"application/pdf"}));w.location.replace(url);
    const timer=setInterval(()=>{if(w.closed){clearInterval(timer);URL.revokeObjectURL(url);}},2000);
  }catch(e){w.close();$("docsEstado").textContent="No se pudo abrir: "+errorText(e);}
}
async function openDocs(r){
  const epoch=s.epoch,uid=s.uid;
  s.docsRow=r;$("docsTitulo").textContent=r.nombre+" · Documentos";$("docsLista").replaceChildren();$("docsEstado").textContent="Consultando PDFs…";$("docs").showModal();
  try{const docs=await listDocs(r.operativo.idAsistencia);if(!active(epoch,uid)||s.docsRow!==r||!$("docs").open)return;r.docs=docs;r.docIssue="";
    $("docsEstado").textContent=docs.length+" archivos adjuntos";
    for(const d of docs){const li=el("li",d.name);li.append(button("Ver",()=>openBlob(d)),el("small",Math.ceil(d.size/1024)+" KB · "+texto(d.created).slice(0,10)));$("docsLista").append(li);}
  }catch(e){if(active(epoch,uid)&&s.docsRow===r){r.docs=null;r.docIssue=errorText(e);$("docsEstado").textContent="No se pudieron consultar: "+r.docIssue;}}
  finally{render();}
}
function safe(v){return texto(v).normalize("NFC").replace(/[\\/:*?"<>|\u0000-\u001f]/g,"_").replace(/^\.+|[. ]+$/g,"").slice(0,100)||"Sin dato";}
function fileName(ext){return "Asistencia-medica-"+$("ano").value+"-"+new Date().toISOString().slice(0,10)+"."+ext;}
function download(blob,name){const url=URL.createObjectURL(blob);const a=el("a");a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);}
function resumen(rows){
  return rows.map(r=>({"Grupo":r.nombre,"ID nómina":r.docId,"Negocio":r.negocio,"Destino":r.destinos.join(" / "),"Inicio":r.inicio,"Fin":r.fin,"Hotel":r.hoteles.join(" / "),"Coordinador":r.coordinadores.join(" / "),"Vendedor":r.vendedor,"Compañía":r.eval?.compania||"","Pax":r.eval?.total??"No verificado","Pax con código":r.eval?.conCodigo??"No verificado","Código coordinador":r.eval?(r.eval.coord?"Sí":"Pendiente"):"No verificado","PDF":r.docs?.length??"No verificado","Estado":flags(r).completo?"Completo":flags(r).revision?"Revisar":"Pendiente","Observaciones":reasons(r).join(" · ")}));
}
function workbook(rows){
  if(!globalThis.XLSX)throw new Error("No se cargó XLSX.");
  const X=globalThis.XLSX,w=X.utils.book_new(),sheet=X.utils.json_to_sheet(resumen(rows));
  sheet["!cols"]=[{wch:34},{wch:18},{wch:16},{wch:25},{wch:12},{wch:12},{wch:30},{wch:30},{wch:24},{wch:22},{wch:12},{wch:18},{wch:20},{wch:12},{wch:15},{wch:65}];
  X.utils.book_append_sheet(w,sheet,"Asistencia");return X.write(w,{type:"array",bookType:"xlsx"});
}
async function exportDocs(rows,kind,epoch,uid){
  const groups=[], seen=new Set(), excluded=[];
  let totalBytes=0;
  // Enumeración nueva: no depender del conteo mostrado ni de URLs públicas.
  await pool(rows,3,async r=>{
    check(epoch,uid);
    if(!r.operativo){excluded.push(r.nombre+" (sin grupo operativo)");return;}
    if(seen.has(r.operativo.idAsistencia))return;
    seen.add(r.operativo.idAsistencia);
    try{
      const docs=await listDocs(r.operativo.idAsistencia);check(epoch,uid);
      r.docs=docs;r.docIssue="";
      if(!docs.length){excluded.push(r.nombre+" (sin PDF)");return;}
      totalBytes+=docs.reduce((sum,d)=>sum+(Number(d.size)||0),0);
      groups.push({r,docs});
    }catch(e){excluded.push(r.nombre+" (no se pudo verificar: "+errorText(e)+")");}
  });
  check(epoch,uid);
  groups.sort((a,b)=>compare(a.r.inicio||"9999",b.r.inicio||"9999")||compare(a.r.nombre,b.r.nombre)||compare(a.r.id,b.r.id));
  if(!groups.length)throw new Error("Ningún grupo seleccionado tiene documentos disponibles. "+excluded.join(" · "));
  if(totalBytes>MAX_EXPORT)throw new Error("Los PDF superan 150 MB. Filtra por destino, fechas o selecciona menos grupos.");
  if(excluded.length&&!confirm("Hay "+excluded.length+" grupos sin documentos disponibles. Continuar con los PDFs encontrados?\n"+excluded.slice(0,15).join("\n")+(excluded.length>15?"\n…":"")))throw new Error("Exportación cancelada.");
  const count=groups.reduce((n,g)=>n+g.docs.length,0);let done=0;
  const failed=[];
  if(kind==="zip"){
    if(!globalThis.JSZip)throw new Error("No se cargó JSZip.");
    const zip=new globalThis.JSZip();
    for(const {r,docs} of groups){
      const folder=zip.folder(safe(r.destinos[0])+"/"+safe(r.nombre+" - "+r.negocio+" - "+r.operativo.idAsistencia));
      for(const [i,d] of docs.entries()){
        check(epoch,uid);status("Preparando ZIP: "+(done+1)+"/"+count+" · "+r.nombre);progress(done,count);
        try{const blob=await getBlob(d.ref,LIMITE_PDF);check(epoch,uid);folder.file(String(i+1).padStart(3,"0")+"-"+safe(d.name.replace(/\.pdf$/i,""))+".pdf",await blob.arrayBuffer());}
        catch(e){check(epoch,uid);failed.push(r.nombre+" / "+d.name+": "+errorText(e));}
        done++;
      }
    }
    if(failed.length===count)throw new Error("No se pudo descargar ningún PDF.");
    if(failed.length&&!confirm("No se pudieron descargar "+failed.length+" PDF. ¿Crear ZIP parcial con informe de errores?"))throw new Error("Exportación cancelada.");
    zip.file("Resumen-asistencia.xlsx",workbook(rows));
    if(excluded.length||failed.length)zip.file("Documentos-no-incluidos.txt",[...excluded,...failed].join("\n"));
    status("Comprimiendo archivos…");const blob=await zip.generateAsync({type:"blob",compression:"STORE"});check(epoch,uid);
    download(blob,fileName("zip"));
  }else{
    if(!globalThis.PDFLib)throw new Error("No se cargó PDF-Lib.");
    const {PDFDocument,StandardFonts,rgb}=globalThis.PDFLib;
    const out=await PDFDocument.create(), font=await out.embedFont(StandardFonts.Helvetica);
    const headings=$("separadores").checked;
    // Helvetica estándar usa WinAnsi: reemplazar caracteres no soportados sin alterar originales.
    function enc(t){return [...texto(t)].map(c=>{try{font.encodeText(c);return c;}catch{return "?";}}).join("");}
    function lines(t,max=78){const a=[];let line="";for(const word of enc(t).split(/\s+/)){if(line.length+word.length+1>max){if(line)a.push(line);line="";}line+=(line?" ":"")+word;}if(line)a.push(line);return a.flatMap(x=>x.match(new RegExp(".{1,"+max+"}","g"))||[""]);}
    function addPage(title,texts){
      let page=out.addPage([595,842]),y=770;
      const heading=(p,t)=>p.drawText(enc(t).slice(0,75),{x:42,y:795,size:15,font,color:rgb(.32,.13,.44)});
      heading(page,title);
      for(const t of texts)for(const line of lines(t,75)){if(y<50){page=out.addPage([595,842]);heading(page,title);y=770;}page.drawText(line,{x:42,y,size:10,font,color:rgb(.15,.15,.15)});y-=18;}
    }
    if(headings)addPage("Asistencia médica · "+$("ano").value,["Grupos incluidos en esta exportación (en orden):",...groups.map(({r},i)=>(i+1)+". "+r.nombre+" · "+r.negocio+" · "+r.destinos.join(" / "))]);
    let added=0;
    for(const {r,docs} of groups){
      if(headings)addPage(r.nombre,["Negocio: "+r.negocio,"Destino: "+r.destinos.join(" / "),"Viaje: "+dmy(r.inicio)+" al "+dmy(r.fin),"Compañía: "+(r.eval?.compania||"Sin dato"),"Coordinador: "+r.coordinadores.join(" / "),"Documentos previstos: "+docs.length]);
      for(const d of docs){
        check(epoch,uid);status("Uniendo PDF "+(done+1)+"/"+count+" · "+r.nombre);progress(done,count);
        try{const blob=await getBlob(d.ref,LIMITE_PDF);check(epoch,uid);const source=await PDFDocument.load(await blob.arrayBuffer());const pages=await out.copyPages(source,source.getPageIndices());if(!pages.length)throw new Error("PDF sin páginas.");for(const page of pages)out.addPage(page);added++;}
        catch(e){check(epoch,uid);failed.push(r.nombre+" / "+d.name+": "+errorText(e));}
        done++;
      }
    }
    if(!added)throw new Error("No se pudo incorporar ningún PDF.");
    if(failed.length&&!confirm("No se pudieron unir "+failed.length+" PDF. ¿Crear PDF parcial con informe de errores?"))throw new Error("Exportación cancelada.");
    if(excluded.length||failed.length)addPage("Documentos no incluidos",[...excluded,...failed]);
    status("Generando PDF unificado…");const bytes=await out.save();check(epoch,uid);
    download(new Blob([bytes],{type:"application/pdf"}),fileName("pdf"));
  }
  status("Exportación preparada: "+(count-failed.length)+" de "+count+" documentos."+(excluded.length||failed.length?" Revisa el informe de documentos no incluidos.":""));
}
async function exportar(kind){
  if(s.loading||s.exporting||!s.complete)return;
  const rows=scope();if(!rows.length)return;
  const epoch=s.epoch,uid=s.uid;
  s.exporting=true;render();
  try{
    check(epoch,uid);
    if(kind==="excel"){download(new Blob([workbook(rows)],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}),fileName("xlsx"));status("Excel preparado: "+rows.length+" grupos.");}
    else await exportDocs(rows,kind,epoch,uid);
  }catch(e){if(active(epoch,uid))status(errorText(e),true);}
  finally{if(active(epoch,uid)){s.exporting=false;$("avance").hidden=true;render();}}
}
for(const id of filtros)$(id).addEventListener(id==="buscar"?"input":"change",()=>{s.selection.clear();render();});
$("todo").onchange=()=>{for(const r of visible())$("todo").checked?s.selection.add(r.id):s.selection.delete(r.id);render();};
$("ano").onchange=()=>{resetFilters();void load();};
$("limpiar").onclick=resetFilters;$("actualizar").onclick=()=>void load();
$("excel").onclick=()=>void exportar("excel");$("zip").onclick=()=>void exportar("zip");$("pdf").onclick=()=>void exportar("pdf");
$("cerrarDetalle").onclick=()=>$("detalle").close();$("detalle").addEventListener("close",()=>void editorClosed());
$("cerrarDocs").onclick=()=>$("docs").close();$("gestionarDocs").onclick=()=>{if(s.docsRow)openEditor(s.docsRow);};
$("docs").addEventListener("close",()=>{s.docsRow=null;});
for(let a=ANO_ACTUAL+3;a>=ANO_ACTUAL-10;a--)$("ano").add(new Option(String(a),String(a)));
$("ano").value=String(ANO_ACTUAL);
onAuthStateChanged(auth,async user=>{
  ++s.epoch;s.uid="";s.manager=null;s.rows=[];s.selection.clear();s.loading=false;s.exporting=false;s.complete=false;s.editor=null;s.docsRow=null;
  $("app").hidden=true;if($("detalle").open)$("detalle").close();if($("docs").open)$("docs").close();$("editor").src="about:blank";
  if(!user){$("authStatus").textContent="Inicia sesión en Sistema Ventas RT.";return;}
  const epoch=s.epoch;
  try{
    const usuario=await getVentasUser(user.email);
    const rol=clave(usuario?.rol);
    // Restringe el panel masivo a cuentas de acceso general. Las reglas Firestore/Storage siguen siendo obligatorias.
    const acceso=await puedeVerGeneral(user.email);
    if(s.epoch!==epoch||auth.currentUser?.uid!==user.uid)return;
    if(!acceso||rol==="vendedor"||!usuario)throw new Error("Tu cuenta no tiene acceso general a este módulo.");
    s.uid=user.uid;s.manager=crearInscripcionesManager({db,usuario:{email:user.email,...usuario}});
    $("authStatus").textContent="";$("app").hidden=false;await load();
  }catch(e){if(s.epoch===epoch)$("authStatus").textContent=errorText(e);}
});
