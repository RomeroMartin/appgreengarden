// ============================================================
// administrador.js — Panel Administrador v3.0
// Retiro inteligente + Venta + Ajuste + Historial
// ============================================================

import { auth, db } from "./firebase-config.js";
import { protegerRuta, logout } from "./auth.js";
import { initImportador, abrirImportador, actualizarProductosImportador } from "./importador-ventas.js";
import { renderResumen, badgeProducto, calcularResumen, debeAvanzar } from "./corte-ventas.js";
import { initConteo, abrirConteo, setProductosConteo } from "./conteo-fisico.js";
import {
  escHtml, fmtN, esDespacho, sectoresDe, stockTotal, getBadge,
  calcularOrigenRetiro, resolverOrigenRetiro, origenRetiroActual,
  aDatetimeLocal, MOTIVOS_SALIDA_DEFAULT, poblarMotivosSalida,
  instalarCandadoMotivoReposicion, ordenarMotivos
} from "./core-inventario.js";
import { icono } from "./iconos.js";
import {
  collection, doc, addDoc, updateDoc, getDocs,
  onSnapshot, query, orderBy, limit, serverTimestamp, writeBatch, increment
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

protegerRuta("Administrador");

let productos     = [];
let movCache      = [];
let movIndex      = {};   // id -> movimiento (para corregir motivo)
let usuarioActual = null;

let motivosSalida = [...MOTIVOS_SALIDA_DEFAULT];

// Administrador: en un retiro por descarte (Vencimiento/Rotura/Merma) el
// origen por defecto es el sector de despacho, pero siempre puede optar por
// descontarlo del acopio.
const PERMITE_ELEGIR_ACOPIO = true;


document.addEventListener("usuarioListo",(e)=>{
  usuarioActual=e.detail;
  document.getElementById("pantalla-carga").style.display="none";
  document.getElementById("contenido").style.display="flex";
  iniciar();
});

document.getElementById("btn-logout").addEventListener("click",logout);

document.querySelectorAll(".tab-btn").forEach(btn=>{
  btn.addEventListener("click",()=>{
    document.querySelectorAll(".tab-btn").forEach(b=>b.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach(c=>c.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("tab-"+btn.dataset.tab).classList.add("active");
  });
});

function abrirModal(id){document.getElementById(id).classList.add("open");}
function cerrarModal(id){document.getElementById(id).classList.remove("open");}
document.querySelectorAll("[data-cerrar]").forEach(b=>b.addEventListener("click",()=>cerrarModal(b.dataset.cerrar)));
document.querySelectorAll(".modal-overlay").forEach(o=>o.addEventListener("click",e=>{if(e.target===o)cerrarModal(o.id);}));

function iniciar() {
  onSnapshot(collection(db,"motivos_salida"),snap=>{
    const lista=snap.docs.map(d=>({id:d.id,...d.data()}));
    motivosSalida=lista.length?lista:[...MOTIVOS_SALIDA_DEFAULT];
  });

  onSnapshot(collection(db,"sectores"),snap=>{
    const sects=snap.docs.map(d=>d.data().nombre);
    document.getElementById("filtro-sector").innerHTML='<option value="">Todos los sectores</option>'+sects.map(s=>`<option value="${s}">${s}</option>`).join("");
  });
  onSnapshot(collection(db,"rubros"),snap=>{
    const rubs=snap.docs.map(d=>d.data().nombre);
    document.getElementById("filtro-rubro").innerHTML='<option value="">Todos los rubros</option>'+rubs.map(r=>`<option value="${r}">${r}</option>`).join("");
  });
  onSnapshot(query(collection(db,"productos"),orderBy("nombre")),snap=>{
    productos=snap.docs.map(d=>({id:d.id,...d.data()}));
    renderStock(); renderAlertas();
    actualizarProductosImportador(productos);
  });
  initImportador({ productos, usuarioActual, onTerminado: () => { cargarMovRecientes(); renderResumen("indicador-corte", productos); renderStock(); } });
  initConteo({ usuarioActual, onAplicado: () => { cargarMovRecientes(); } });
  cargarHistorial();
  cargarMovRecientes();
}

document.getElementById("filtro-sector").addEventListener("change",renderStock);
document.getElementById("filtro-rubro").addEventListener("change",renderStock);
document.getElementById("filtro-busqueda").addEventListener("input",renderStock);

let alertasAbierto=false;
function renderAlertas() {
  const alertas=productos.filter(p=>{const min=p.stock_minimo;return min!=null&&min!==""&&stockTotal(p)<=min;});
  const sec=document.getElementById("seccion-alertas"),lst=document.getElementById("lista-alertas");
  if(!alertas.length){sec.style.display="none";return;}
  sec.style.display="block";
  document.getElementById("alertas-count").textContent=`(${alertas.length})`;
  lst.innerHTML=alertas.map(p=>`<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid rgba(217,83,79,0.15);"><span style="font-size:0.88rem;font-weight:600;">${escHtml(p.nombre)}</span><span style="font-weight:700;color:var(--critico-txt);">${fmtN(stockTotal(p))} / ${p.stock_minimo} ${escHtml(p.unidad_medida||"")}</span></div>`).join("");
  lst.style.display=alertasAbierto?"block":"none";
  document.getElementById("alertas-chevron").style.transform=alertasAbierto?"rotate(180deg)":"";
  const header=document.getElementById("alertas-header");
  if(header&&!header.dataset.wired){
    header.dataset.wired="1";
    header.addEventListener("click",()=>{
      alertasAbierto=!alertasAbierto;
      lst.style.display=alertasAbierto?"block":"none";
      document.getElementById("alertas-chevron").style.transform=alertasAbierto?"rotate(180deg)":"";
    });
  }
}

function renderStock() {
  const _resumen=calcularResumen(productos);
  const _masReciente=_resumen.masReciente;
  const sector=document.getElementById("filtro-sector").value;
  const rubro=document.getElementById("filtro-rubro").value;
  const busq=document.getElementById("filtro-busqueda").value.toLowerCase();
  const cont=document.getElementById("lista-stock");
  let lista=productos;
  if(sector)lista=lista.filter(p=>p.sector===sector);
  if(rubro) lista=lista.filter(p=>p.rubro===rubro);
  if(busq)  lista=lista.filter(p=>p.nombre.toLowerCase().includes(busq));
  if(!lista.length){cont.innerHTML='<div class="empty-state"><p>Sin resultados.</p></div>';return;}
  cont.innerHTML=lista.map(p=>{
    const dep=p.stock_deposito??0;const des=p.stock_despacho??{};
    const total=stockTotal(p);const badge=getBadge(p);
    const tipoBadge=esDespacho(p)
      ?`<span style="font-size:0.65rem;background:var(--verde-claro);color:var(--verde);padding:2px 8px;border-radius:10px;font-weight:600;display:inline-flex;align-items:center;">${icono("despacho",{size:12})}</span>`
      :`<span style="font-size:0.65rem;background:var(--bg-secondary);color:var(--texto-3);padding:2px 8px;border-radius:10px;font-weight:600;display:inline-flex;align-items:center;">${icono("materia",{size:12})}</span>`;
    const desglose=Object.entries(des).filter(([,v])=>v!==0).map(([k,v])=>{const neg=v<0;return `<span style="font-size:0.75rem;background:var(--bg-secondary);padding:2px 8px;border-radius:4px;margin:2px;${neg?'color:var(--critico-txt);':''}">${escHtml(k)}: <strong>${fmtN(v)}</strong></span>`;}).join("");
    return `<div class="item-row" style="flex-direction:column;align-items:flex-start;gap:6px;">
      <div style="display:flex;justify-content:space-between;align-items:center;width:100%;">
        <div><div class="item-nombre">${escHtml(p.nombre)} ${tipoBadge}</div><div class="item-meta">Acopio: ${escHtml(p.sector||"—")} · ${escHtml(p.rubro||"—")}</div></div>
        <div style="text-align:right;flex-shrink:0;">
          <div style="font-size:0.9rem;font-weight:600;color:var(--texto-2);">Total: ${fmtN(total)} ${p.unidad_medida||""}</div>
          ${badge?`<span class="stock-badge ${badge.cls}">${badge.label}</span>`:""}
        </div>
      </div>
      <div style="font-size:0.78rem;color:var(--texto-3);display:flex;align-items:center;gap:4px;flex-wrap:wrap;">${icono("acopio",{size:13})} Acopio: <strong style="color:var(--texto-2);">${fmtN(dep)}</strong> ${desglose?`· ${desglose}`:""}</div>
      ${badgeProducto(p,_masReciente)?`<div style="margin-top:2px;">${badgeProducto(p,_masReciente)}</div>`:""}
    </div>`;
  }).join("");
  renderResumen("indicador-corte", productos);
}

function setupCant(mId,maId,inId){
  const i=document.getElementById(inId);
  document.getElementById(mId).addEventListener("click",()=>{i.value=Math.max(0.1,parseFloat((parseFloat(i.value)||0)-1).toFixed(2));});
  document.getElementById(maId).addEventListener("click",()=>{i.value=parseFloat((parseFloat(i.value)||0)+1).toFixed(2);});
}
setupCant("ent-menos","ent-mas","ent-cantidad");
setupCant("sal-menos","sal-mas","sal-cantidad");
setupCant("vta-menos","vta-mas","vta-cantidad");

function poblarSelect(id,lista=productos){document.getElementById(id).innerHTML=lista.map(p=>`<option value="${p.id}">${p.nombre}</option>`).join("");}
function actualizarUnidad(sId,spanId){const p=productos.find(x=>x.id===document.getElementById(sId).value);document.getElementById(spanId).textContent=p?`(${p.unidad_medida})`:"";}
function ubicacionesDe(prod){const desp=prod.stock_despacho||{};const locs=[{key:"acopio",label:"Acopio",val:prod.stock_deposito??0}];const sectores=[...new Set([...(prod.sectores_asignados||[]),...Object.keys(desp)])];for(const s of sectores)locs.push({key:"desp:"+s,label:"Despacho · "+s,val:desp[s]??0});return locs;}
function poblarUbicacionesAjuste(){const prod=productos.find(p=>p.id===document.getElementById("ajt-producto").value);const sel=document.getElementById("ajt-ubicacion");if(!prod){sel.innerHTML="";document.getElementById("ajt-actual").textContent="";return;}sel.innerHTML=ubicacionesDe(prod).map(u=>`<option value="${u.key}">${u.label} (actual: ${fmtN(u.val)} ${prod.unidad_medida||""})</option>`).join("");actualizarActualAjuste();}
function actualizarActualAjuste(){const prod=productos.find(p=>p.id===document.getElementById("ajt-producto").value);const sel=document.getElementById("ajt-ubicacion");const hint=document.getElementById("ajt-actual");if(!prod||!sel.value){hint.textContent="";return;}const u=ubicacionesDe(prod).find(x=>x.key===sel.value);hint.textContent=u?`· actual: ${fmtN(u.val)}`:"";document.getElementById("ajt-stock").placeholder=u?String(fmtN(u.val)):"0";}
function setupBuscador(bId,sId,uId,extra,fuente){
  const lista=()=>fuente?fuente():productos;
  document.getElementById(bId).oninput=()=>{
    const t=document.getElementById(bId).value.toLowerCase();
    const f=t?lista().filter(p=>p.nombre.toLowerCase().includes(t)):lista();
    document.getElementById(sId).innerHTML=f.map(p=>`<option value="${p.id}">${p.nombre}</option>`).join("");
    actualizarUnidad(sId,uId); if(extra)extra();
  };
  document.getElementById(sId).onchange=()=>{actualizarUnidad(sId,uId);if(extra)extra();};
}

// ── ENTRADA ───────────────────────────────────────────────────
document.getElementById("btn-mov-entrada").addEventListener("click",()=>{
  poblarSelect("ent-producto");
  document.getElementById("ent-busqueda").value="";
  document.getElementById("ent-cantidad").value="1";
  document.getElementById("ent-obs").value="";
  actualizarUnidad("ent-producto","ent-unidad");
  setupBuscador("ent-busqueda","ent-producto","ent-unidad");
  document.getElementById("msg-entrada").classList.remove("show");
  abrirModal("modal-entrada");
});

document.getElementById("btn-confirmar-entrada").addEventListener("click",async()=>{
  const tipo=document.getElementById("ent-tipo").value;
  const prodId=document.getElementById("ent-producto").value;
  const cantidad=parseFloat(document.getElementById("ent-cantidad").value)||0;
  const motivo=tipo==="INGRESO_PROVEEDOR"?"Proveedor":"Producción";
  const obs=document.getElementById("ent-obs").value.trim();
  const msgEl=document.getElementById("msg-entrada");
  const btn=document.getElementById("btn-confirmar-entrada");
  const prod=productos.find(p=>p.id===prodId);
  if(!prod||cantidad<=0){mostrarMsg(msgEl,"error","Completá los campos.");return;}
  btn.disabled=true;btn.innerHTML='<span class="spinner"></span>';
  try{
    await addDoc(collection(db,"movimientos"),{fecha_hora:serverTimestamp(),id_usuario:auth.currentUser?.uid||null,nombre_usuario:usuarioActual.nombre,id_producto:prodId,nombre_producto:prod.nombre,tipo,cantidad,unidad:prod.unidad_medida,motivo:obs?`${motivo} — ${obs}`:motivo,origen:"externo",destino:"acopio"});
    await updateDoc(doc(db,"productos",prodId),{stock_deposito:increment(cantidad)});
    mostrarMsg(msgEl,"ok",`✓ ${cantidad} ${prod.unidad_medida} de ${prod.nombre} ingresados al acopio.`);
    document.getElementById("ent-cantidad").value="1"; cargarMovRecientes();
  }catch(err){mostrarMsg(msgEl,"error","Error: "+err.message);}
  finally{btn.disabled=false;btn.innerHTML="Registrar entrada";}
});

// ── RETIRO INTELIGENTE v3.5 ───────────────────────────────────
function actualizarInfoRetiro() {
  const prod=productos.find(p=>p.id===document.getElementById("sal-producto").value);
  poblarMotivosSalida(productos, motivosSalida);
  const grupoSector=document.getElementById("sal-grupo-sector");
  const infoDestino=document.getElementById("sal-info-destino");
  const grupoOrigen=document.getElementById("sal-grupo-origen");
  if(!prod){grupoSector.style.display="none";infoDestino.style.display="none";if(grupoOrigen)grupoOrigen.style.display="none";return;}

  const motivoObj=motivosSalida.find(m=>m.nombre===document.getElementById("sal-motivo").value);

  // ── Selector de origen inteligente (descarte → despacho por defecto;
  // otros motivos → Acopio/despacho solo si el acopio está sin stock) ──
  let origenEsDespacho=false;
  let origenForzado=null;
  if(grupoOrigen){
    const infoOrigen=calcularOrigenRetiro(prod, motivoObj, PERMITE_ELEGIR_ACOPIO);
    if(infoOrigen.mostrar){
      const sel=document.getElementById("sal-origen");
      const clave=`${prod.id}::${motivoObj?.nombre??""}`;
      if(sel.dataset.clave!==clave){
        sel.innerHTML=infoOrigen.opciones.map(o=>`<option value="${o.value}">${o.label}</option>`).join("");
        sel.value=infoOrigen.origenDefault;
        sel.dataset.clave=clave;
        sel.dataset.prod=prod.id;
        sel.onchange=actualizarInfoRetiro;
      }
      grupoOrigen.style.display="";
      origenEsDespacho=origenRetiroActual()!=="acopio";
    }else{
      grupoOrigen.style.display="none";
      document.getElementById("sal-origen").dataset.prod="";
      if(infoOrigen.forzado){origenEsDespacho=true;origenForzado=infoOrigen.origenDefault;}
    }
  }

  const transfiere=!!(motivoObj&&motivoObj.transfiere)&&!origenEsDespacho;

  if(origenEsDespacho){
    grupoSector.style.display="none";
    infoDestino.style.display="";
    const origen=origenForzado||origenRetiroActual();
    infoDestino.innerHTML=`<div style="background:var(--bajo-bg);border:1px solid #F0D9B5;border-radius:var(--radio-input);padding:10px 14px;font-size:0.82rem;color:var(--bajo-txt);">↓ Se descuenta de <strong>${origen}</strong> (sector de despacho). No suma a ningún otro lado.</div>`;
    return;
  }

  if(transfiere&&esDespacho(prod)){
    const sects=sectoresDe(prod);
    if(sects.length>1){
      grupoSector.style.display="";
      document.getElementById("sal-sector-destino").innerHTML=sects.map(s=>`<option value="${s}">${s}</option>`).join("");
      infoDestino.style.display="none";
    }else if(sects.length===1){
      grupoSector.style.display="none";
      infoDestino.style.display="";
      infoDestino.innerHTML=`<div style="background:var(--verde-claro);border:1px solid var(--verde-suave);border-radius:var(--radio-input);padding:10px 14px;font-size:0.82rem;color:var(--texto-2);">${icono("reposicion",{size:14})} ${motivoObj.nombre} — el stock irá automáticamente a <strong style="color:var(--verde);">${sects[0]}</strong></div>`;
    }else{
      grupoSector.style.display="none";
      infoDestino.style.display="";
      infoDestino.innerHTML=`<div style="background:var(--bajo-bg);border:1px solid #F0D9B5;border-radius:var(--radio-input);padding:10px 14px;font-size:0.82rem;color:var(--bajo-txt);">${icono("alerta",{size:13})} Producto de despacho sin sector asignado.</div>`;
    }
  }else{
    grupoSector.style.display="none";
    infoDestino.style.display="";
    infoDestino.innerHTML=`<div style="background:var(--bg-secondary);border:1px solid var(--borde);border-radius:var(--radio-input);padding:10px 14px;font-size:0.82rem;color:var(--texto-3);">↓ Solo descuenta del acopio${esDespacho(prod)?"":" (materia prima)"}</div>`;
  }
}

document.getElementById("btn-mov-salida").addEventListener("click",()=>{
  poblarSelect("sal-producto");
  document.getElementById("sal-busqueda").value="";
  document.getElementById("sal-cantidad").value="1";
  document.getElementById("sal-obs").value="";
  const go=document.getElementById("sal-grupo-origen");
  if(go)go.style.display="none";
  document.getElementById("sal-origen").dataset.prod="";
  document.getElementById("sal-motivo").onchange=actualizarInfoRetiro;
  actualizarUnidad("sal-producto","sal-unidad");
  setupBuscador("sal-busqueda","sal-producto","sal-unidad",actualizarInfoRetiro);
  actualizarInfoRetiro();
  document.getElementById("msg-salida").classList.remove("show");
  abrirModal("modal-salida");
});

// Al volver a la app, reasegura el motivo por defecto del retiro (el primero en orden, el "1 -").
instalarCandadoMotivoReposicion(actualizarInfoRetiro);

document.getElementById("btn-confirmar-salida").addEventListener("click",async()=>{
  const prodId=document.getElementById("sal-producto").value;
  const cantidad=parseFloat(document.getElementById("sal-cantidad").value)||0;
  const motivo=document.getElementById("sal-motivo").value;
  const obs=document.getElementById("sal-obs").value.trim();
  const msgEl=document.getElementById("msg-salida");
  const btn=document.getElementById("btn-confirmar-salida");
  const prod=productos.find(p=>p.id===prodId);
  if(!prod||cantidad<=0){mostrarMsg(msgEl,"error","Completá los campos.");return;}

  const motivoObj=motivosSalida.find(m=>m.nombre===motivo);
  const origen=resolverOrigenRetiro(prod, motivoObj, PERMITE_ELEGIR_ACOPIO);

  // ── Retiro desde un sector de despacho (descarte, o acopio sin stock) ──
  if(origen!=="acopio"){
    const stockSector=prod.stock_despacho?.[origen]??0;
    if(cantidad>stockSector){mostrarMsg(msgEl,"error",`Stock insuficiente en ${origen}. Hay ${stockSector} ${prod.unidad_medida}.`);return;}
    btn.disabled=true;btn.innerHTML='<span class="spinner"></span>';
    try{
      await updateDoc(doc(db,"productos",prodId),{[`stock_despacho.${origen}`]:increment(-cantidad)});
      await addDoc(collection(db,"movimientos"),{fecha_hora:serverTimestamp(),id_usuario:auth.currentUser?.uid||null,nombre_usuario:usuarioActual.nombre,id_producto:prodId,nombre_producto:prod.nombre,tipo:"RETIRO",cantidad,unidad:prod.unidad_medida,motivo:obs?`${motivo} — ${obs}`:motivo,origen,destino:"consumo"});
      mostrarMsg(msgEl,"ok",`✓ Retiro de ${cantidad} ${prod.unidad_medida} de ${prod.nombre} desde ${origen}.`);
      document.getElementById("sal-cantidad").value="1"; cargarMovRecientes();
    }catch(err){mostrarMsg(msgEl,"error","Error: "+err.message);}
    finally{btn.disabled=false;btn.innerHTML="Registrar retiro";}
    return;
  }

  // ── Retiro desde acopio (flujo normal) ──
  if(cantidad>(prod.stock_deposito??0)){mostrarMsg(msgEl,"error",`Stock insuficiente en acopio. Hay ${prod.stock_deposito??0} ${prod.unidad_medida}.`);return;}
  btn.disabled=true;btn.innerHTML='<span class="spinner"></span>';
  try{
    const motivoObj=motivosSalida.find(m=>m.nombre===motivo);
    const transfiere=!!(motivoObj&&motivoObj.transfiere);
    let destino="consumo";
    if(transfiere&&esDespacho(prod)){
      const sects=sectoresDe(prod);
      if(sects.length>1)destino=document.getElementById("sal-sector-destino").value;
      else if(sects.length===1)destino=sects[0];
      else throw new Error("El producto no tiene sector de despacho asignado.");
      const batch=writeBatch(db);
      batch.update(doc(db,"productos",prodId),{stock_deposito:increment(-cantidad),[`stock_despacho.${destino}`]:increment(cantidad)});
      await batch.commit();
    }else{
      await updateDoc(doc(db,"productos",prodId),{stock_deposito:increment(-cantidad)});
    }
    await addDoc(collection(db,"movimientos"),{fecha_hora:serverTimestamp(),id_usuario:auth.currentUser?.uid||null,nombre_usuario:usuarioActual.nombre,id_producto:prodId,nombre_producto:prod.nombre,tipo:"RETIRO",cantidad,unidad:prod.unidad_medida,motivo:obs?`${motivo} — ${obs}`:motivo,origen:"acopio",destino});
    mostrarMsg(msgEl,"ok",destino!=="consumo"?`✓ Retiro de ${cantidad} ${prod.unidad_medida} de ${prod.nombre} → ${destino}.`:`✓ Retiro registrado: ${cantidad} ${prod.unidad_medida} de ${prod.nombre} (${motivo}).`);
    document.getElementById("sal-cantidad").value="1"; cargarMovRecientes();
  }catch(err){mostrarMsg(msgEl,"error","Error: "+err.message);}
  finally{btn.disabled=false;btn.innerHTML="Registrar retiro";}
});

// ── VENTA ─────────────────────────────────────────────────────
function actualizarSectoresVenta() {
  const prod=productos.find(p=>p.id===document.getElementById("vta-producto").value);
  const sel=document.getElementById("vta-sector");
  if(!prod||!esDespacho(prod)){sel.innerHTML='<option value="">—</option>';return;}
  sel.innerHTML=sectoresDe(prod).map(s=>{
    const stock=prod.stock_despacho?.[s]??0;
    return `<option value="${s}">${s} (${stock} ${prod.unidad_medida})</option>`;
  }).join("");
}

document.getElementById("btn-mov-venta").addEventListener("click",()=>{
  const soloDespacho=()=>productos.filter(esDespacho);
  poblarSelect("vta-producto",soloDespacho());
  document.getElementById("vta-busqueda").value="";
  document.getElementById("vta-cantidad").value="1";
  document.getElementById("vta-obs").value="";
  setupBuscador("vta-busqueda","vta-producto","vta-unidad",actualizarSectoresVenta,soloDespacho);
  actualizarUnidad("vta-producto","vta-unidad");
  actualizarSectoresVenta();
  const ahora=new Date();
  const inicioDia=new Date(ahora.getFullYear(),ahora.getMonth(),ahora.getDate(),0,0);
  document.getElementById("vta-desde").value=aDatetimeLocal(inicioDia);
  document.getElementById("vta-hasta").value=aDatetimeLocal(ahora);
  document.getElementById("msg-venta").classList.remove("show");
  abrirModal("modal-venta");
});

document.getElementById("btn-confirmar-venta").addEventListener("click",async()=>{
  const prodId=document.getElementById("vta-producto").value;
  const cantidad=parseFloat(document.getElementById("vta-cantidad").value)||0;
  const sector=document.getElementById("vta-sector").value;
  const obs=document.getElementById("vta-obs").value.trim();
  const desdeVal=document.getElementById("vta-desde").value;
  const hastaVal=document.getElementById("vta-hasta").value;
  const msgEl=document.getElementById("msg-venta");
  const btn=document.getElementById("btn-confirmar-venta");
  const prod=productos.find(p=>p.id===prodId);
  if(!prod||cantidad<=0||!sector){mostrarMsg(msgEl,"error","Completá los campos.");return;}
  if(!hastaVal){mostrarMsg(msgEl,"error","Indicá hasta qué fecha y hora corresponde la venta.");return;}
  const fechaHasta=new Date(hastaVal);
  // Criterio unificado con el importador: la venta SIEMPRE se registra, aunque
  // supere el stock del sector. Firestore aplica increment(-cantidad) y el stock
  // puede quedar negativo → sirve de señal de faltante (antes se bloqueaba con un
  // Math.max/return, ocultando la discrepancia).
  btn.disabled=true;btn.innerHTML='<span class="spinner"></span>';
  try{
    await updateDoc(doc(db,"productos",prodId),{[`stock_despacho.${sector}`]:increment(-cantidad)});
    await addDoc(collection(db,"movimientos"),{fecha_hora:serverTimestamp(),id_usuario:auth.currentUser?.uid||null,nombre_usuario:usuarioActual.nombre,id_producto:prodId,nombre_producto:prod.nombre,tipo:"VENTA",cantidad,unidad:prod.unidad_medida,motivo:obs||"Venta",origen:sector,destino:"salon",periodo_desde:desdeVal?new Date(desdeVal):null,periodo_hasta:fechaHasta});
    if(debeAvanzar(prod.ventas_hasta,fechaHasta)){
      await updateDoc(doc(db,"productos",prodId),{ventas_hasta:fechaHasta});
    }
    mostrarMsg(msgEl,"ok",`✓ Venta registrada desde ${sector}.`);
    document.getElementById("vta-cantidad").value="1";
    actualizarSectoresVenta(); cargarMovRecientes();
  }catch(err){mostrarMsg(msgEl,"error","Error: "+err.message);}
  finally{btn.disabled=false;btn.innerHTML="Confirmar venta";}
});

// ── AJUSTE ────────────────────────────────────────────────────
document.getElementById("btn-mov-importar").addEventListener("click",abrirImportador);

document.getElementById("btn-mov-ajuste").addEventListener("click",()=>{
  abrirModal("modal-ajuste-tipo");
});

document.getElementById("btn-ajuste-rapido").addEventListener("click",()=>{
  cerrarModal("modal-ajuste-tipo");
  poblarSelect("ajt-producto");
  document.getElementById("ajt-busqueda").value="";
  document.getElementById("ajt-stock").value="";
  document.getElementById("ajt-motivo").value="";
  actualizarUnidad("ajt-producto","ajt-unidad");
  setupBuscador("ajt-busqueda","ajt-producto","ajt-unidad",poblarUbicacionesAjuste);
  poblarUbicacionesAjuste();
  document.getElementById("ajt-ubicacion").onchange=actualizarActualAjuste;
  document.getElementById("msg-ajuste").classList.remove("show");
  abrirModal("modal-ajuste");
});

document.getElementById("btn-ajuste-conteo").addEventListener("click",()=>{
  cerrarModal("modal-ajuste-tipo");
  document.getElementById("pantalla-movimientos-normal").style.display="none";
  document.getElementById("pantalla-conteo").style.display="";
  setProductosConteo(productos);
  abrirConteo();
});

document.getElementById("conteo-btn-volver").addEventListener("click",()=>{
  document.getElementById("pantalla-conteo").style.display="none";
  document.getElementById("pantalla-movimientos-normal").style.display="";
});

document.getElementById("btn-confirmar-ajuste").addEventListener("click",async()=>{
  const prodId=document.getElementById("ajt-producto").value;
  const nuevoStock=parseFloat(document.getElementById("ajt-stock").value);
  const motivo=document.getElementById("ajt-motivo").value.trim();
  const ubic=document.getElementById("ajt-ubicacion").value;
  const msgEl=document.getElementById("msg-ajuste");
  const btn=document.getElementById("btn-confirmar-ajuste");
  const prod=productos.find(p=>p.id===prodId);
  if(!prod||isNaN(nuevoStock)){mostrarMsg(msgEl,"error","Ingresá el nuevo stock.");return;}
  if(!ubic){mostrarMsg(msgEl,"error","Elegí la ubicación a ajustar.");return;}
  if(!motivo){mostrarMsg(msgEl,"error","El motivo es obligatorio.");return;}
  let stockAnterior,update,lugar;
  if(ubic==="acopio"){stockAnterior=prod.stock_deposito??0;lugar="acopio";}
  else{const sector=ubic.slice(5);stockAnterior=prod.stock_despacho?.[sector]??0;lugar=sector;}
  // Se aplica la DIFERENCIA con increment (no el valor absoluto): así el ajuste
  // compone con ventas/reposiciones/importaciones concurrentes en vez de pisarlas
  // (mismo criterio que entradas/salidas/importación, que ya usan increment).
  const delta=nuevoStock-stockAnterior;
  update=(ubic==="acopio")?{stock_deposito:increment(delta)}:{[`stock_despacho.${lugar}`]:increment(delta)};
  btn.disabled=true;btn.innerHTML='<span class="spinner"></span>';
  try{
    await updateDoc(doc(db,"productos",prodId),update);
    await addDoc(collection(db,"movimientos"),{fecha_hora:serverTimestamp(),id_usuario:auth.currentUser?.uid||null,nombre_usuario:usuarioActual.nombre,id_producto:prodId,nombre_producto:prod.nombre,tipo:"AJUSTE",cantidad:Math.abs(nuevoStock-stockAnterior),unidad:prod.unidad_medida,motivo:`Ajuste ${lugar}: ${motivo} (${stockAnterior} → ${nuevoStock})`,origen:lugar,destino:lugar});
    mostrarMsg(msgEl,"ok",`✓ ${lugar} ajustado de ${stockAnterior} a ${nuevoStock} ${prod.unidad_medida}.`);
    cargarMovRecientes();
  }catch(err){mostrarMsg(msgEl,"error","Error: "+err.message);}
  finally{btn.disabled=false;btn.innerHTML="Aplicar ajuste";}
});

// ── MOVIMIENTOS Y HISTORIAL ───────────────────────────────────
const COLORES_MOV={INGRESO_PROVEEDOR:"var(--normal-txt)",INGRESO_PRODUCCION:"var(--normal-txt)",RETIRO:"var(--critico-txt)",VENTA:"var(--verde)",AJUSTE:"var(--texto-2)"};
const LABELS_MOV={INGRESO_PROVEEDOR:"↑ Proveedor",INGRESO_PRODUCCION:"↑ Producción",RETIRO:"↓ Retiro",VENTA:`${icono("venta",{size:12})} Venta`,AJUSTE:`${icono("ajuste",{size:12})} Ajuste`};

function filaMov(m){
  const ts=m.fecha_hora?.toDate?.();
  const fecha=ts?ts.toLocaleDateString("es-AR",{day:"2-digit",month:"2-digit"}):"—";
  const hora=ts?ts.toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false}):"";
  const color=COLORES_MOV[m.tipo]||"var(--texto-2)";
  const label=LABELS_MOV[m.tipo]||escHtml(m.tipo);
  const destinoExtra=(m.tipo==="RETIRO"&&m.destino&&m.destino!=="produccion"&&m.destino!=="consumo")?` → ${escHtml(m.destino)}`:"";
  const corregido=m.corregido?` <span style="font-size:0.62rem;background:var(--bg-secondary);color:var(--texto-3);padding:1px 6px;border-radius:5px;display:inline-flex;align-items:center;gap:3px;">${icono("editar",{size:10})} corregido</span>`:"";
  const btnEditar=(m.tipo==="RETIRO"&&m.id)?`<button class="btn-icono" onclick="abrirEditarMotivo('${m.id}')" title="Editar retiro" style="padding:2px 7px;">${icono("editar",{size:16})}</button>`:"";
  return `<div class="mov-row"><div class="mov-header"><span class="mov-producto">${escHtml(m.nombre_producto||"—")}</span><div style="display:flex;align-items:center;gap:8px;"><span style="font-size:0.85rem;font-weight:700;color:${color};">${escHtml(m.cantidad)} ${escHtml(m.unidad||"")}</span>${btnEditar}</div></div><div class="mov-meta">${fecha} ${hora} · <span style="color:${color};font-weight:600;">${label}${destinoExtra}</span> · ${escHtml(m.nombre_usuario||"—")} · ${escHtml(m.motivo||"")}${corregido}</div></div>`;
}

async function cargarMovRecientes() {
  const cont=document.getElementById("lista-mov-recientes");
  const snap=await getDocs(query(collection(db,"movimientos"),orderBy("fecha_hora","desc"),limit(20)));
  if(snap.empty){cont.innerHTML='<div class="empty-state"><p>Sin movimientos.</p></div>';return;}
  const lista=snap.docs.map(d=>({id:d.id,...d.data()}));
  lista.forEach(m=>{movIndex[m.id]=m;});
  cont.innerHTML=lista.map(filaMov).join("");
}

async function cargarHistorial() {
  const snap=await getDocs(query(collection(db,"movimientos"),orderBy("fecha_hora","desc"),limit(200)));
  movCache=snap.docs.map(d=>({id:d.id,...d.data()}));
  movCache.forEach(m=>{movIndex[m.id]=m;});
  const usrs=[...new Set(movCache.map(m=>m.nombre_usuario).filter(Boolean))].sort();
  const prods=[...new Set(movCache.map(m=>m.nombre_producto).filter(Boolean))].sort();
  document.getElementById("filtro-hist-usuario").innerHTML='<option value="">Todos los usuarios</option>'+usrs.map(u=>`<option value="${u}">${u}</option>`).join("");
  document.getElementById("filtro-hist-producto").innerHTML='<option value="">Todos los productos</option>'+prods.map(p=>`<option value="${p}">${p}</option>`).join("");
  renderHistorial();
}

function aplicarFiltros() {
  const tipo=document.getElementById("filtro-hist-tipo").value;
  const usr=document.getElementById("filtro-hist-usuario").value;
  const prod=document.getElementById("filtro-hist-producto").value;
  const desde=document.getElementById("filtro-hist-desde").value;
  const hasta=document.getElementById("filtro-hist-hasta").value;
  let lista=[...movCache];
  if(tipo) lista=lista.filter(m=>m.tipo===tipo);
  if(usr)  lista=lista.filter(m=>m.nombre_usuario===usr);
  if(prod) lista=lista.filter(m=>m.nombre_producto===prod);
  if(desde)lista=lista.filter(m=>{const ts=m.fecha_hora?.toDate?.();return ts&&ts>=new Date(desde+"T00:00:00");});
  if(hasta)lista=lista.filter(m=>{const ts=m.fecha_hora?.toDate?.();return ts&&ts<=new Date(hasta+"T23:59:59");});
  return lista;
}

function renderHistorial() {
  const cont=document.getElementById("lista-historial");
  const lista=aplicarFiltros();
  if(!lista.length){cont.innerHTML='<div class="empty-state"><p>Sin resultados.</p></div>';return;}
  cont.innerHTML=lista.map(filaMov).join("");
}

// ── EDITAR RETIRO (producto, cantidad, motivo) + ELIMINAR ──
// Reverse + apply: revierte el efecto del movimiento ORIGINAL (producto,
// cantidad, origen y destino reales) y aplica el editado. Si cambia el
// producto, la reversión toca el viejo y la aplicación el nuevo (dos docs).
// Eliminar = solo revertir y borrar el movimiento.
let edmMov=null;
const esDestinoSector=(x)=>!!x&&!["consumo","produccion","externo","salon","acopio",""].includes(x);
function efectoRetiro(origen,destino,cantidad){
  const ef={acopio:0,despacho:{}};
  if(!origen||origen==="acopio"){
    ef.acopio-=cantidad;
    if(esDestinoSector(destino))ef.despacho[destino]=(ef.despacho[destino]||0)+cantidad;
  }else{
    ef.despacho[origen]=(ef.despacho[origen]||0)-cantidad;
    if(esDestinoSector(destino))ef.despacho[destino]=(ef.despacho[destino]||0)+cantidad;
  }
  return ef;
}
const edmProdSel=()=>productos.find(p=>p.id===document.getElementById("edm-producto").value);
const edmCant=()=>parseFloat(document.getElementById("edm-cantidad").value);
function edmPoblarProductos(filtro){
  const sel=document.getElementById("edm-producto");
  const actual=sel.value;
  const t=(filtro||"").toLowerCase();
  const lista=productos.slice().sort((a,b)=>(a.nombre||"").localeCompare(b.nombre||""));
  const f=t?lista.filter(p=>(p.nombre||"").toLowerCase().includes(t)):lista;
  sel.innerHTML=f.map(p=>`<option value="${p.id}">${escHtml(p.nombre)}</option>`).join("");
  if(actual&&f.some(p=>p.id===actual))sel.value=actual;
}
function edmPoblarMotivos(desdeMovimiento=false){
  const m=edmMov;if(!m)return;
  const prod=edmProdSel();
  const sel=document.getElementById("edm-motivo");
  const prev=desdeMovimiento?(m.motivo||"").split(" — ")[0]:(sel.value||(m.motivo||"").split(" — ")[0]);
  const desdeDespacho=!!(m.origen&&m.origen!=="acopio");
  let opciones=motivosSalida;
  if((prod&&!esDespacho(prod))||desdeDespacho)opciones=motivosSalida.filter(x=>!x.transfiere);
  opciones=ordenarMotivos(opciones);
  sel.innerHTML=opciones.map(x=>`<option value="${escHtml(x.nombre)}" ${x.nombre===prev?"selected":""}>${escHtml(x.nombre)}${x.transfiere?" (→ despacho)":""}</option>`).join("");
  if(!opciones.some(x=>x.nombre===prev)&&opciones[0])sel.value=opciones[0].nombre;
}
window.abrirEditarMotivo=(id)=>{
  const m=movIndex[id];
  if(!m||m.tipo!=="RETIRO")return;
  edmMov=m;
  document.getElementById("edm-info").innerHTML=`<div><strong>${escHtml(m.nombre_producto)}</strong> · original: ${escHtml(m.cantidad)} ${escHtml(m.unidad||"")}</div><div style="color:var(--texto-3);font-size:0.78rem;margin-top:2px;">Motivo actual: ${escHtml(m.motivo||"—")} · salió de <strong>${escHtml(m.origen||"acopio")}</strong>${esDestinoSector(m.destino)?" → "+escHtml(m.destino):""}</div>`;
  document.getElementById("edm-buscar").value="";
  edmPoblarProductos("");
  document.getElementById("edm-producto").value=m.id_producto;
  document.getElementById("edm-cantidad").value=m.cantidad;
  edmPoblarMotivos(true);
  document.getElementById("edm-confirm-eliminar").style.display="none";
  document.getElementById("msg-editar-motivo").classList.remove("show");
  edmActualizar();
  abrirModal("modal-editar-motivo");
};
function edmDestinoNuevo(prod,newTransf){
  if(!newTransf)return "consumo";
  const sects=sectoresDe(prod);
  if(!sects.length)return null;
  return sects.length>1?document.getElementById("edm-sector").value:sects[0];
}
function edmEsTransfNuevo(){
  const m=edmMov;if(!m)return false;
  const prod=edmProdSel();
  const origen=m.origen||"acopio";
  const mo=motivosSalida.find(x=>x.nombre===document.getElementById("edm-motivo").value);
  return !!(mo&&mo.transfiere)&&esDespacho(prod)&&origen==="acopio";
}
function edmDeltas(incluirApply){
  const m=edmMov;
  const origen=m.origen||"acopio";
  const deltas={};
  const add=(pid,ef,sign)=>{
    if(!deltas[pid])deltas[pid]={acopio:0,despacho:{}};
    deltas[pid].acopio+=sign*ef.acopio;
    Object.keys(ef.despacho).forEach(s=>{deltas[pid].despacho[s]=(deltas[pid].despacho[s]||0)+sign*ef.despacho[s];});
  };
  add(m.id_producto,efectoRetiro(origen,m.destino,m.cantidad),-1);
  if(incluirApply){
    const prod=edmProdSel();
    if(prod){
      const newDestino=edmEsTransfNuevo()?edmDestinoNuevo(prod,true):"consumo";
      add(prod.id,efectoRetiro(origen,newDestino,edmCant()||0),+1);
    }
  }
  return deltas;
}
function edmFmtDeltas(deltas){
  const lineas=[];
  Object.keys(deltas).forEach(pid=>{
    const p=productos.find(x=>x.id===pid);
    const u=(p&&p.unidad_medida)||"";
    const partes=[];
    if(deltas[pid].acopio)partes.push(`acopio ${deltas[pid].acopio>0?"+":""}${+deltas[pid].acopio.toFixed(3)} ${u}`);
    Object.keys(deltas[pid].despacho).forEach(s=>{const d=deltas[pid].despacho[s];if(d)partes.push(`${s} ${d>0?"+":""}${+d.toFixed(3)} ${u}`);});
    if(partes.length)lineas.push(`${escHtml(p?p.nombre:"producto eliminado")}: ${partes.join(", ")}`);
  });
  return lineas;
}
function edmActualizar(){
  const m=edmMov;if(!m)return;
  const prod=edmProdSel();
  const newTransf=edmEsTransfNuevo();
  const grupo=document.getElementById("edm-grupo-sector");
  if(newTransf){
    const sects=sectoresDe(prod);
    document.getElementById("edm-sector").innerHTML=sects.map(s=>`<option value="${s}" ${s===m.destino?"selected":""}>${s}</option>`).join("");
    grupo.style.display=sects.length>1?"":"none";
  }else{grupo.style.display="none";}
  const lineas=edmFmtDeltas(edmDeltas(true));
  document.getElementById("edm-preview").innerHTML=lineas.length
    ?`Ajuste de stock: <strong>${lineas.join(" · ")}</strong>.`
    :"Sin cambios de stock — solo se actualiza la etiqueta del motivo.";
}
function edmAplicarLocal(deltas){
  Object.keys(deltas).forEach(pid=>{
    const p=productos.find(x=>x.id===pid);if(!p)return;
    if(deltas[pid].acopio)p.stock_deposito=+(((p.stock_deposito??0)+deltas[pid].acopio)).toFixed(4);
    const desp={...(p.stock_despacho||{})};
    Object.keys(deltas[pid].despacho).forEach(s=>{const d=deltas[pid].despacho[s];if(d)desp[s]=+(((desp[s]??0)+d)).toFixed(4);});
    p.stock_despacho=desp;
  });
}
document.getElementById("edm-buscar").addEventListener("input",(e)=>{edmPoblarProductos(e.target.value);});
document.getElementById("edm-producto").addEventListener("change",()=>{edmPoblarMotivos();edmActualizar();});
document.getElementById("edm-cantidad").addEventListener("input",edmActualizar);
document.getElementById("edm-motivo").addEventListener("change",edmActualizar);
document.getElementById("edm-sector").addEventListener("change",edmActualizar);
document.getElementById("btn-confirmar-editar-motivo").addEventListener("click",async()=>{
  const m=edmMov;
  const msgEl=document.getElementById("msg-editar-motivo");
  const btn=document.getElementById("btn-confirmar-editar-motivo");
  if(!m)return;
  const newProd=edmProdSel();
  if(!newProd){mostrarMsg(msgEl,"error","Elegí un producto válido.");return;}
  const newCant=edmCant();
  if(!(newCant>0)){mostrarMsg(msgEl,"error","La cantidad debe ser mayor a 0.");return;}
  const nuevo=document.getElementById("edm-motivo").value;
  const base=(m.motivo||"").split(" — ")[0];
  const obs=(m.motivo||"").includes(" — ")?(m.motivo||"").split(" — ").slice(1).join(" — "):"";
  const origen=m.origen||"acopio";
  const newTransf=edmEsTransfNuevo();
  const newDestino=newTransf?edmDestinoNuevo(newProd,true):"consumo";
  if(newTransf&&!newDestino){mostrarMsg(msgEl,"error","El producto no tiene sector de despacho asignado.");return;}
  const cambios=newProd.id!==m.id_producto||newCant!==m.cantidad||nuevo!==base||newDestino!==m.destino;
  if(!cambios){mostrarMsg(msgEl,"error","No hiciste ningún cambio.");return;}
  const deltas=edmDeltas(true);
  btn.disabled=true;btn.innerHTML='<span class="spinner"></span>';
  try{
    const batch=writeBatch(db);
    Object.keys(deltas).forEach(pid=>{
      if(!productos.some(p=>p.id===pid))return;
      const upd={};
      if(deltas[pid].acopio)upd.stock_deposito=increment(deltas[pid].acopio);
      Object.keys(deltas[pid].despacho).forEach(s=>{const d=deltas[pid].despacho[s];if(d)upd[`stock_despacho.${s}`]=increment(d);});
      if(Object.keys(upd).length)batch.update(doc(db,"productos",pid),upd);
    });
    batch.update(doc(db,"movimientos",m.id),{id_producto:newProd.id,nombre_producto:newProd.nombre,cantidad:newCant,unidad:newProd.unidad_medida||m.unidad||"",motivo:obs?`${nuevo} — ${obs}`:nuevo,destino:newDestino,origen,corregido:true,motivo_anterior:m.motivo,fecha_correccion:serverTimestamp()});
    await batch.commit();
    edmAplicarLocal(deltas);
    m.id_producto=newProd.id;m.nombre_producto=newProd.nombre;m.cantidad=newCant;m.unidad=newProd.unidad_medida||m.unidad||"";
    m.motivo=obs?`${nuevo} — ${obs}`:nuevo;m.destino=newDestino;m.corregido=true;
    cerrarModal("modal-editar-motivo");
    cargarMovRecientes();renderStock();
    if(movCache.length)renderHistorial();
  }catch(err){mostrarMsg(msgEl,"error","Error: "+err.message);}
  finally{btn.disabled=false;btn.innerHTML="Aplicar cambios";}
});
// ── ELIMINAR MOVIMIENTO ──
document.getElementById("btn-eliminar-mov").addEventListener("click",()=>{
  if(!edmMov)return;
  const lineas=edmFmtDeltas(edmDeltas(false));
  document.getElementById("edm-eliminar-preview").innerHTML=`Se eliminará este retiro y se devolverá el stock. ${lineas.length?`Ajuste: <strong>${lineas.join(" · ")}</strong>.`:""}`;
  document.getElementById("edm-confirm-eliminar").style.display="";
});
document.getElementById("btn-cancelar-eliminar").addEventListener("click",()=>{
  document.getElementById("edm-confirm-eliminar").style.display="none";
});
document.getElementById("btn-confirmar-eliminar").addEventListener("click",async()=>{
  const m=edmMov;
  const msgEl=document.getElementById("msg-editar-motivo");
  const btn=document.getElementById("btn-confirmar-eliminar");
  if(!m)return;
  const deltas=edmDeltas(false);
  btn.disabled=true;btn.innerHTML='<span class="spinner"></span>';
  try{
    const batch=writeBatch(db);
    Object.keys(deltas).forEach(pid=>{
      if(!productos.some(p=>p.id===pid))return;
      const upd={};
      if(deltas[pid].acopio)upd.stock_deposito=increment(deltas[pid].acopio);
      Object.keys(deltas[pid].despacho).forEach(s=>{const d=deltas[pid].despacho[s];if(d)upd[`stock_despacho.${s}`]=increment(d);});
      if(Object.keys(upd).length)batch.update(doc(db,"productos",pid),upd);
    });
    batch.delete(doc(db,"movimientos",m.id));
    await batch.commit();
    edmAplicarLocal(deltas);
    delete movIndex[m.id];
    movCache=movCache.filter(x=>x.id!==m.id);
    cerrarModal("modal-editar-motivo");
    cargarMovRecientes();renderStock();
    if(movCache.length)renderHistorial();
  }catch(err){mostrarMsg(msgEl,"error","Error: "+err.message);}
  finally{btn.disabled=false;btn.innerHTML="Sí, eliminar";}
});

document.getElementById("btn-aplicar-filtros").addEventListener("click",renderHistorial);
document.getElementById("btn-limpiar-filtros").addEventListener("click",()=>{
  ["filtro-hist-tipo","filtro-hist-usuario","filtro-hist-producto","filtro-hist-desde","filtro-hist-hasta"].forEach(id=>document.getElementById(id).value="");
  renderHistorial();
});

document.getElementById("btn-exportar-excel").addEventListener("click",async()=>{
  const lista=aplicarFiltros();
  if(!lista.length){alert("No hay datos para exportar.");return;}
  const btn=document.getElementById("btn-exportar-excel");
  btn.disabled=true;btn.textContent="Generando...";
  const XLSX=await import("https://cdn.sheetjs.com/xlsx-0.20.1/package/xlsx.mjs");
  const filas=lista.map(m=>{const ts=m.fecha_hora?.toDate?.();return{"Fecha":ts?ts.toLocaleDateString("es-AR"):"—","Hora":ts?ts.toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false}):"—","Producto":m.nombre_producto||"—","Tipo":m.tipo||"—","Cantidad":m.cantidad??0,"Unidad":m.unidad||"—","Origen":m.origen||"—","Destino":m.destino||"—","Motivo":m.motivo||"—","Usuario":m.nombre_usuario||"—"};});
  const ws=XLSX.utils.json_to_sheet(filas);ws["!cols"]=[{wch:12},{wch:8},{wch:28},{wch:20},{wch:10},{wch:10},{wch:15},{wch:15},{wch:35},{wch:20}];
  const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,ws,"Historial");
  XLSX.writeFile(wb,`historial-administrador-${new Date().toLocaleDateString("es-AR").replace(/\//g,"-")}.xlsx`);
  btn.disabled=false;btn.innerHTML=icono("exportar",{size:15})+" Exportar a Excel";
});

function mostrarMsg(el,tipo,texto){el.textContent=texto;el.className=`msg show msg-${tipo==="error"?"error":"ok"}`;}

// El sello de versión lo aplica js/version.js (cargado desde el HTML de la vista).
