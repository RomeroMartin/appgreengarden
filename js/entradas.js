// ============================================================
// entradas.js — Cargador de Entradas v2.0
// Ingreso Proveedor + Ingreso Producción
// ============================================================

import { auth, db } from "./firebase-config.js";
import { protegerRuta, logout } from "./auth.js";
import { escHtml } from "./core-inventario.js";
import { calcularConsumoProduccion, agregarConsumoAlBatch } from "./produccion.js";
import {
  collection, doc, addDoc, updateDoc, getDocs, onSnapshot,
  query, orderBy, limit, where, serverTimestamp, writeBatch, increment
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

protegerRuta("Cargador Entradas");

let productos     = [];
let usuarioActual = null;

document.addEventListener("usuarioListo", async (e) => {
  usuarioActual = e.detail;
  document.getElementById("pantalla-carga").style.display = "none";
  document.getElementById("contenido").style.display      = "flex";
  document.getElementById("saludo").textContent = `Hola, ${usuarioActual.nombre.split(" ")[0]} 👋`;
  await cargarProductos();
  cargarEntradasHoy();
});

document.getElementById("btn-logout").addEventListener("click", logout);

async function cargarProductos() {
  const sel  = document.getElementById("ent-producto");
  const busq = document.getElementById("ent-busqueda");

  // Repuebla el <select> respetando la búsqueda y conservando la selección
  // (los <option> se identifican por id, que no cambia entre snapshots).
  const refrescar = () => {
    const prev = sel.value;
    const t    = busq.value.toLowerCase();
    const lista = t ? productos.filter(p=>p.nombre.toLowerCase().includes(t)) : productos;
    sel.innerHTML = lista.length ? lista.map(p=>`<option value="${p.id}">${p.nombre}</option>`).join("") : '<option value="">Sin resultados</option>';
    if (prev && lista.some(p=>p.id===prev)) sel.value = prev;
    actualizarInfo();
  };

  sel.addEventListener("change", actualizarInfo);
  busq.addEventListener("input", refrescar);

  // Stock EN VIVO: onSnapshot mantiene el "Stock actual" mostrado siempre
  // sincronizado con Firestore (antes: getDocs una sola vez → quedaba congelado).
  onSnapshot(query(collection(db,"productos"), orderBy("nombre")), (snap) => {
    productos = snap.docs.map(d => ({ id:d.id, ...d.data() }));
    refrescar();
  });
}

function actualizarInfo() {
  const prod = productos.find(p=>p.id===document.getElementById("ent-producto").value);
  const info = document.getElementById("producto-info");
  if (prod) {
    info.style.display = "";
    document.getElementById("stock-actual-display").textContent = `${prod.stock_deposito??0} ${prod.unidad_medida}`;
    document.getElementById("ent-unidad").textContent = `(${prod.unidad_medida})`;
  } else {
    info.style.display = "none";
    document.getElementById("ent-unidad").textContent = "";
  }
}

const inputCant = document.getElementById("ent-cantidad");
document.getElementById("ent-menos").addEventListener("click",()=>{ inputCant.value=Math.max(0.1,parseFloat((parseFloat(inputCant.value)||0)-1).toFixed(2)); });
document.getElementById("ent-mas").addEventListener("click",()=>{ inputCant.value=parseFloat((parseFloat(inputCant.value)||0)+1).toFixed(2); });

document.getElementById("btn-confirmar-entrada").addEventListener("click", async () => {
  const tipo     = document.getElementById("ent-tipo").value;
  const prodId   = document.getElementById("ent-producto").value;
  const cantidad = parseFloat(document.getElementById("ent-cantidad").value) || 0;
  const motivo   = tipo === "INGRESO_PROVEEDOR" ? "Proveedor" : "Producción";
  const obs      = document.getElementById("ent-obs").value.trim();
  const msgEl    = document.getElementById("msg-entrada");
  const btn      = document.getElementById("btn-confirmar-entrada");
  const prod     = productos.find(p=>p.id===prodId);
  if (!prod || cantidad <= 0) { mostrarMsg(msgEl,"error","Completá los campos."); return; }
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
  try {
    // Ingreso Producción + receta de producción → descuenta insumos en el mismo batch.
    const consumos = (tipo === "INGRESO_PRODUCCION") ? calcularConsumoProduccion(prod, cantidad) : [];
    const batch = writeBatch(db);
    const movRef = doc(collection(db,"movimientos"));
    batch.set(movRef, {
      fecha_hora: serverTimestamp(), id_usuario: auth.currentUser?.uid || null,
      nombre_usuario: usuarioActual.nombre, id_producto: prodId,
      nombre_producto: prod.nombre, tipo, cantidad, unidad: prod.unidad_medida,
      motivo: obs ? `${motivo} — ${obs}` : motivo, origen: "externo", destino: "acopio",
      ...(consumos.length ? { consumo_produccion: consumos } : {})
    });
    batch.update(doc(db,"productos",prodId), { stock_deposito: increment(cantidad) });
    agregarConsumoAlBatch(batch, { plato: prod, consumos, produccionId: movRef.id,
      usuarioNombre: usuarioActual.nombre, existe: (pid) => productos.some(p => p.id === pid) });
    await batch.commit();
    prod.stock_deposito = (prod.stock_deposito??0) + cantidad;
    // Reflejo local del consumo de insumos (permite negativo)
    for (const c of consumos) { const ins = productos.find(p => p.id === c.id); if (ins) ins.stock_deposito = (ins.stock_deposito??0) - c.cantidad; }
    actualizarInfo();
    mostrarFlash(`↑ ${cantidad} ${prod.unidad_medida} de ${prod.nombre} ingresados`);
    document.getElementById("ent-cantidad").value = "1";
    document.getElementById("ent-obs").value = "";
    msgEl.classList.remove("show");
    cargarEntradasHoy();
  } catch(err) { mostrarMsg(msgEl,"error","Error: "+err.message); }
  finally { btn.disabled = false; btn.innerHTML = "Registrar entrada"; }
});

async function cargarEntradasHoy() {
  const cont = document.getElementById("lista-entradas-hoy");
  const hoy  = new Date(); hoy.setHours(0,0,0,0);
  // Filtramos por fecha (solo hoy) en Firestore → evita descargar todo el historial.
  // Es un rango sobre un solo campo, no requiere índice compuesto. El filtro por
  // usuario y tipo se hace en el código.
  const snap = await getDocs(query(collection(db,"movimientos"),
    where("fecha_hora",">=",hoy)
  ));
  const hoyMovs = snap.docs.filter(d => {
    const m = d.data();
    const ts = m.fecha_hora?.toDate?.();
    return ts && ts >= hoy && m.id_usuario === auth.currentUser?.uid && (m.tipo === "INGRESO_PROVEEDOR" || m.tipo === "INGRESO_PRODUCCION");
  }).sort((a,b)=>(b.data().fecha_hora?.toDate?.()||0)-(a.data().fecha_hora?.toDate?.()||0));
  if (!hoyMovs.length) { cont.innerHTML='<div class="empty-state"><p>Sin entradas hoy.</p></div>'; return; }
  const labels = { INGRESO_PROVEEDOR:"↑ Proveedor", INGRESO_PRODUCCION:"↑ Producción" };
  cont.innerHTML = hoyMovs.map(d=>{
    const m=d.data(); const ts=m.fecha_hora?.toDate?.();
    const hora=ts?ts.toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false}):"";
    return `<div class="mov-mini"><div><div style="font-size:0.88rem;font-weight:600;">${escHtml(m.nombre_producto)}</div><div style="font-size:0.72rem;color:var(--texto-3);">${hora} · ${labels[m.tipo]||escHtml(m.tipo)} · ${escHtml(m.motivo||"—")}</div></div><span style="font-size:0.9rem;font-weight:700;color:var(--normal-txt);">+${escHtml(m.cantidad)} ${escHtml(m.unidad||"")}</span></div>`;
  }).join("");
}

function mostrarFlash(texto="✓ Registrado") { const el=document.getElementById("flash-ok"); el.textContent=texto; el.classList.add("show"); setTimeout(()=>el.classList.remove("show"),2500); }
function mostrarMsg(el,tipo,texto) { el.textContent=texto; el.className=`msg show msg-${tipo==="error"?"error":"ok"}`; }

// El sello de versión lo aplica js/version.js (cargado desde el HTML de la vista).
