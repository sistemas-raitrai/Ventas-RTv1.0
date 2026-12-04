import { auth, db, getVentasUser } from "./firebase-init.js";
import {
  crearInscripcionesManager,
  camposPasajero,
  esPersonaViajeraConteo
} from "./inscripciones-manager.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.7.3/firebase-auth.js";
import {
  collection, doc, getDocs, getDocFromServer, query, where, limit,
  runTransaction, serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.7.3/firebase-firestore.js";

import {
  getStorage, ref as refStorage, getMetadata, listAll, uploadBytes, getBlob, deleteObject
} from "https://www.gstatic.com/firebasejs/11.7.3/firebase-storage.js";

const CLAVE_CODIGO_COORDINADOR = "coordinador_grupo";
const LIMITE_PDF = 20 * 1024 * 1024;
const COLECCION = "ventas_asistencia_medica";
const COLUMNAS = ["Nombres", "Apellidos", "RUT", "Código de asistencia"];
const $ = (id) => document.getElementById(id);
const texto = (valor) => String(valor ?? "").trim();
const clave = (valor) => texto(valor).normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

let sesion = 0;
let contexto;

function mostrarEstado(mensaje, error = false) {
  $("estado").textContent = mensaje;
  $("estado").dataset.error = String(error);
}

function proveedor(valor) {
  const nombre = clave(valor);
  if (/^assist\s*card(?: |$)/.test(nombre)) return "assist_card";
  if (/^universal(?: assistance)?(?: |$)/.test(nombre)) return "universal";
  return "";
}

function rutNormalizado(valor) {
  const limpio = texto(valor).toUpperCase().replace(/[.\s-]/g, "");
  if (!/^\d{6,9}[0-9K]$/.test(limpio)) return "";
  const cuerpo = limpio.slice(0, -1).replace(/^0+(?=\d)/, "");
  let suma = 0;
  let factor = 2;
  for (const digito of [...cuerpo].reverse()) {
    suma += Number(digito) * factor;
    factor = factor === 7 ? 2 : factor + 1;
  }
  const resto = 11 - (suma % 11);
  const dv = resto === 11 ? "0" : resto === 10 ? "K" : String(resto);
  return dv === limpio.at(-1) ? cuerpo + dv : "";
}

function agregarAlIndice(indice, llave, valor) {
  if (!llave) return;
  if (!indice.has(llave)) indice.set(llave, []);
  indice.get(llave).push(valor);
}

function prepararPasajeros(nomina) {
  const porRut = new Map();
  const porId = new Map();
  const pasajeros = nomina.filter(esPersonaViajeraConteo).map((item) => {
    const documento = texto(camposPasajero.documento(item));
    const tipo = clave(item.tipoDocumento || item.identificacion?.tipoDocumento);
    const pasajero = {
      id: texto(item.id),
      nombre: [camposPasajero.nombres(item), camposPasajero.apellidos(item)].map(texto).filter(Boolean).join(" "),
      documento,
      rut: tipo.includes("pasap") ? "" : rutNormalizado(documento)
    };
    agregarAlIndice(porRut, pasajero.rut, pasajero);
    agregarAlIndice(porId, pasajero.id, pasajero);
    return pasajero;
  });
  for (const pasajero of pasajeros) {
    if (pasajero.rut && porRut.get(pasajero.rut).length === 1) {
      pasajero.llave = "rut_" + pasajero.rut;
    } else if (pasajero.id && porId.get(pasajero.id).length === 1) {
      pasajero.llave = "id_" + pasajero.id;
    }
  }
  pasajeros.sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  return { pasajeros, porRut };
}

async function buscarGruposPorNegocio(numero, ano) {
  const valoresNumero = /^\d+$/.test(numero) && Number.isSafeInteger(Number(numero))
    ? [numero, Number(numero)] : [numero];
  const valoresAno = /^\d{4}$/.test(ano) ? [ano, Number(ano)] : [ano];
  const resultados = await Promise.all(valoresNumero.flatMap((negocio) =>
    valoresAno.map((anoViaje) => getDocs(query(
      collection(db, "grupos"),
      where("numeroNegocio", "==", negocio),
      where("anoViaje", "==", anoViaje),
      limit(2)
    )))
  ));
  return [...new Map(resultados.flatMap((resultado) =>
    resultado.docs.map((snapshot) => [snapshot.id, snapshot.ref])
  )).values()];
}

async function encontrarGrupoOperativo(grupo) {
  const numero = texto(grupo.data?.numeroNegocio);
  const ano = texto(grupo.data?.anoViaje);
  if (!numero || !ano) throw new Error("La nómina debe tener número de negocio y año de viaje.");
  const exactos = await buscarGruposPorNegocio(numero, ano);
  if (exactos.length > 1) {
    throw new Error("Hay varios grupos operativos con ese negocio y año. Revisa la coincidencia en Grupos.");
  }
  if (exactos.length === 1) {
    return { idAsistencia: exactos[0].id, registros: [{ ref: exactos[0], numero }], numero, ano };
  }
  if (!/^\d+(?:\s*-\s*\d+)+$/.test(numero) || !/^\d{4}$/.test(ano)) {
    throw new Error("No se encontró un grupo operativo con el mismo negocio y año de la nómina.");
  }

  const negocios = numero.split("-").map(texto);
  if (new Set(negocios).size !== negocios.length) {
    throw new Error("El número de negocio combinado contiene negocios repetidos.");
  }
  const registros = await Promise.all(negocios.map(async (negocio) => {
    const coincidencias = await buscarGruposPorNegocio(negocio, ano);
    if (coincidencias.length !== 1) {
      throw new Error(coincidencias.length
        ? `Hay más de un grupo operativo para el negocio ${negocio} en ${ano}.`
        : `No se encontró el grupo operativo del negocio ${negocio} en ${ano}.`);
    }
    return { ref: coincidencias[0], numero: negocio };
  }));
  const idAsistencia = "fusion_" + ano + "_" + [...negocios].sort().join("-");
  return { idAsistencia, registros, numero, ano };
}

function descripcionSeguro(registros) {
  const valores = new Set(registros.map(({ seguro }) => seguro));
  if (valores.size === 1) {
    return "En Grupos figura " + (registros[0].seguro || "sin compañía asignada") + ".";
  }
  return "Seguro Médico por negocio: " + registros.map(({ numero, seguro }) =>
    `${numero}: ${seguro || "sin asignar"}`
  ).join(" · ") + ". Al guardar, se aplicará la compañía seleccionada a todos.";
}

function codigoIndividual(pasajero) {
  return pasajero.llave ? contexto.individuales[pasajero.llave] || "" : "";
}

function actualizarResumen() {
  const modalidad = proveedor($("compania").value);
  const total = contexto.pasajeros.length;
  const listos = modalidad === "universal"
    ? (texto($("codigoGrupal").value) ? total : 0)
    : modalidad === "assist_card" ? contexto.pasajeros.filter(codigoIndividual).length : 0;
  $("resumen").textContent = modalidad
    ? `${total} viajeros · ${listos} con código · ${total - listos} pendientes`
    : `${total} viajeros · Selecciona una compañía para asignar códigos.`;
}

function celda(fila, contenido) {
  const td = fila.insertCell();
  if (typeof contenido === "string") td.textContent = contenido;
  else td.append(contenido);
}

function renderizar() {
  const modalidad = proveedor($("compania").value);
  $("campoGrupal").hidden = modalidad !== "universal";
  $("campoCodigoCoordinador").hidden = false;
  $("codigoCoordinador").value = contexto.individuales[CLAVE_CODIGO_COORDINADOR] || "";
  $("estadoCoordinador").hidden = true;
  $("importacion").hidden = modalidad !== "assist_card";
  $("guardar").disabled = !modalidad;
  $("guardar").textContent = "Guardar asistencia médica";
  const cuerpo = $("pasajeros");
  cuerpo.replaceChildren();
  for (const pasajero of contexto.pasajeros) {
    const fila = cuerpo.insertRow();
    celda(fila, pasajero.nombre || "Pasajero");
    celda(fila, pasajero.documento || "Sin documento");
    if (modalidad !== "assist_card" || !pasajero.llave) {
      celda(fila, modalidad === "universal"
        ? texto($("codigoGrupal").value) || "Pendiente"
        : modalidad === "assist_card" ? "Revisar identificación" : "—");
      continue;
    }
    const input = document.createElement("input");
    input.maxLength = 120;
    input.autocomplete = "off";
    input.setAttribute("aria-label", "Código de " + (pasajero.nombre || pasajero.documento || "pasajero"));
    input.value = codigoIndividual(pasajero);
    input.addEventListener("input", () => {
      contexto.individuales[pasajero.llave] = texto(input.value);
      limpiarRevision();
      actualizarResumen();
    });
    celda(fila, input);
  }
  actualizarResumen();
}

function limpiarRevision() {
  contexto.revision = [];
  $("revision").hidden = true;
  $("detalleExcel").replaceChildren();
  $("excel").value = "";
}

async function iniciar(user, revisionSesion) {
  if (!user) throw new Error("Inicia sesión en Sistema Ventas RT para continuar.");
  const id = texto(new URLSearchParams(location.search).get("id"));
  if (!id || id.includes("/")) throw new Error("Abre esta pantalla desde el detalle de Gestión Nómina.");
  $("volver").href = "./gestion-nomina.html?grupo=" + encodeURIComponent(id);

  const manager = crearInscripcionesManager({
    db,
    usuario: { email: user.email, ...await getVentasUser(user.email) }
  });
  const grupo = await manager.resolverGrupo(id);
  if (!grupo?.docId) throw new Error("No se pudo resolver la nómina del grupo.");
  const [operativo, nomina] = await Promise.all([
    encontrarGrupoOperativo(grupo),
    manager.cargarNomina(grupo)
  ]);
  const refAsistencia = doc(db, COLECCION, operativo.idAsistencia);
  const [gruposSnap, asistenciaSnap] = await Promise.all([
    Promise.all(operativo.registros.map(({ ref }) => getDocFromServer(ref))),
    getDocFromServer(refAsistencia)
  ]);
  if (revisionSesion !== sesion) return;
  if (gruposSnap.some((snapshot) => !snapshot.exists())) {
    throw new Error("Uno de los grupos operativos ya no está disponible.");
  }
  operativo.registros.forEach((registro, indice) => {
    const datosGrupo = gruposSnap[indice].data();
    if (texto(datosGrupo.numeroNegocio) !== registro.numero ||
        texto(datosGrupo.anoViaje) !== operativo.ano) {
      throw new Error("Uno de los grupos operativos cambió. Recarga la página.");
    }
    registro.seguro = texto(datosGrupo.asistenciaEnViajes);
  });
  const seguros = [...new Set(operativo.registros.map(({ seguro }) => seguro).filter(Boolean))];
  const seguro = seguros.length === 1 ? seguros[0] : "";
  const datos = asistenciaSnap.data() || {};
  contexto = {
    ...prepararPasajeros(nomina),
    manager, grupo, operativo, refAsistencia,
    uid: user.uid, version: datos.version || 0,
    proveedorGuardado: datos.proveedor || "",
    hayCodigos: Boolean(datos.codigoGrupal || Object.keys(datos.individuales || {}).some((clave) => clave !== CLAVE_CODIGO_COORDINADOR)),
    individuales: Object.assign(Object.create(null), datos.individuales || {}),
    revision: []
  };
  $("grupo").textContent = `${grupo.data?.nombreGrupo || gruposSnap[0].data().nombreGrupo || "Grupo"} · Negocio ${operativo.numero} · ${operativo.ano}`;
  $("seguroActual").textContent = descripcionSeguro(operativo.registros);
  $("compania").value = seguro;
  $("codigoGrupal").value = datos.codigoGrupal || "";
  limpiarRevision();
  renderizar();
  $("formulario").hidden = false;
  mostrarEstado("");
  void consultarPdf(contexto);
}

function carpetaPdf(actual) {
  return refStorage(getStorage(auth.app),
    `ventas/asistencia-medica/${actual.operativo.idAsistencia}`);
}

function mostrarPdf(mensaje = "") {
  const actual = contexto;
  const documentos = actual?.documentosPdf || [];
  const disponible = Boolean(actual?.pdfConsultado && !actual.pdfOcupado);
  $("archivoPdf").disabled = !disponible;
  $("subirPdf").disabled = !disponible || !$("archivoPdf").files.length;
  $("revisarPdf").hidden = !actual || actual.pdfConsultado || actual.pdfOcupado;
  $("estadoPdf").textContent = mensaje || (documentos.length
    ? `Documentos adjuntos: ${documentos.length}.`
    : "Sin PDFs adjuntos.");

  const lista = $("documentosPdf");
  lista.replaceChildren();
  lista.hidden = !documentos.length;
  for (const documento of documentos) {
    const { referencia, nombre, detalle } = documento;
    const fila = document.createElement("li");
    const boton = botonIconoPdf(
      "Ver PDF", `Ver ${nombre} (${detalle})`,
      "M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12z M15 12a3 3 0 1 0-6 0 3 3 0 0 0 6 0z",
      disponible, () => abrirPdf(referencia)
    );
    const eliminar = botonIconoPdf(
      "Eliminar PDF", `Eliminar ${nombre} (${detalle})`,
      "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 10v7 M14 10v7",
      disponible, () => eliminarPdf(documento)
    );
    const informacion = document.createElement("small");
    informacion.textContent = detalle;
    fila.append(document.createTextNode(nombre + " "), informacion,
      document.createTextNode(" "), boton, document.createTextNode(" "), eliminar);
    lista.append(fila);
  }
}

function botonIconoPdf(accion, etiqueta, trazado, disponible, ejecutar) {
  const boton = document.createElement("button");
  boton.type = "button";
  boton.title = accion;
  boton.setAttribute("aria-label", etiqueta);
  boton.disabled = !disponible;
  Object.assign(boton.style, {
    display: "inline-grid",
    placeItems: "center",
    width: "36px",
    height: "36px",
    padding: "0",
    verticalAlign: "middle"
  });

  const svg = "http://www.w3.org/2000/svg";
  const icono = document.createElementNS(svg, "svg");
  icono.setAttribute("viewBox", "0 0 24 24");
  icono.setAttribute("width", "18");
  icono.setAttribute("height", "18");
  icono.setAttribute("fill", "none");
  icono.setAttribute("stroke", "currentColor");
  icono.setAttribute("stroke-width", "1.8");
  icono.setAttribute("stroke-linecap", "round");
  icono.setAttribute("stroke-linejoin", "round");
  icono.setAttribute("aria-hidden", "true");
  const linea = document.createElementNS(svg, "path");
  linea.setAttribute("d", trazado);
  icono.append(linea);
  boton.append(icono);
  boton.addEventListener("click", ejecutar);
  return boton;
}

function datosPdf(referencia, metadata) {
  const fecha = new Date(metadata.timeCreated);
  const fechaCarga = Number.isNaN(fecha.getTime()) ? "" : fecha.toLocaleString("es-CL", {
    timeZone: "America/Santiago",
    dateStyle: "short",
    timeStyle: "short"
  });
  const tamano = Number.isFinite(metadata.size) ? `${Math.ceil(metadata.size / 1024)} KB` : "";
  const identificador = referencia.name.match(/^anexo-([a-f0-9]{8})-/)?.[1] || "PDF original";
  return {
    referencia,
    nombre: metadata.customMetadata?.nombreOriginal || referencia.name,
    detalle: [fechaCarga, tamano, identificador].filter(Boolean).join(" · ")
  };
}

async function consultarPdf(actual) {
  actual.pdfOcupado = true;
  actual.pdfConsultado = false;
  mostrarPdf("Comprobando documentos…");
  let mensaje = "";
  try {
    const { items } = await listAll(carpetaPdf(actual));
    const documentos = await Promise.all(items
      .filter((referencia) => /\.pdf$/i.test(referencia.name))
      .map(async (referencia) => datosPdf(referencia, await getMetadata(referencia))));
    actual.documentosPdf = documentos.sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
    actual.pdfConsultado = true;
  } catch (error) {
    mensaje = error.code === "storage/unauthorized"
      ? "Storage no permite listar o consultar los PDFs con esta cuenta."
      : "No se pudieron consultar los PDFs de este grupo.";
  } finally {
    actual.pdfOcupado = false;
    if (contexto === actual) mostrarPdf(mensaje);
  }
}

async function validarPdf(archivo) {
  if (!/\.pdf$/i.test(archivo.name) || archivo.size < 5 || archivo.size > LIMITE_PDF) {
    throw new Error("Selecciona un PDF de hasta 20 MB.");
  }
  if (await archivo.slice(0, 5).text() !== "%PDF-") {
    throw new Error("El archivo no tiene un encabezado PDF válido.");
  }
}

async function subirPdf() {
  const actual = contexto;
  const archivos = Array.from($("archivoPdf").files);
  if (!actual?.pdfConsultado || actual.pdfOcupado || !archivos.length) return;
  actual.pdfOcupado = true;
  mostrarPdf("Subiendo documentos…");
  const errores = [];
  let cargados = 0;
  try {
    for (const archivo of archivos) {
      try {
        await validarPdf(archivo);
        if (contexto !== actual || auth.currentUser?.uid !== actual.uid) return;
        const referencia = refStorage(carpetaPdf(actual), `anexo-${crypto.randomUUID()}.pdf`);
        const { metadata } = await uploadBytes(referencia, archivo, {
          contentType: "application/pdf",
          cacheControl: "private, no-store",
          customMetadata: { nombreOriginal: archivo.name.slice(0, 200) }
        });
        actual.documentosPdf.push(datosPdf(referencia, metadata));
        cargados += 1;
      } catch (error) {
        errores.push(`${archivo.name} (${error.code === "storage/unauthorized"
          ? "sin permiso de Storage" : error.code ? "error de carga" : error.message})`);
      }
    }
  } finally {
    actual.pdfOcupado = false;
    if (contexto === actual) {
      $("archivoPdf").value = "";
      actual.documentosPdf.sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
      const detalle = errores.length ? " Pendientes: " + errores.join(" · ") : "";
      mostrarPdf(`Archivos adjuntados en esta carga: ${cargados}.${detalle}`);
    }
  }
}

async function abrirPdf(referencia) {
  const actual = contexto;
  if (!actual?.pdfConsultado || actual.pdfOcupado) return;
  const visor = window.open("about:blank", "_blank");
  if (!visor) {
    mostrarPdf("Permite las ventanas emergentes para abrir el PDF.");
    return;
  }
  visor.opener = null;
  visor.document.body.textContent = "Cargando documento PDF…";
  actual.pdfOcupado = true;
  mostrarPdf("Abriendo PDF…");
  let mensaje = "";
  try {
    const archivo = await getBlob(referencia, LIMITE_PDF);
    if (contexto !== actual || auth.currentUser?.uid !== actual.uid || visor.closed) {
      visor.close();
      return;
    }
    const pdf = new Blob([archivo], { type: "application/pdf" });
    const url = URL.createObjectURL(pdf);
    visor.location.replace(url);
    const reloj = window.setInterval(() => {
      if (!visor.closed) return;
      URL.revokeObjectURL(url);
      window.clearInterval(reloj);
    }, 2000);
  } catch (error) {
    visor.close();
    mensaje = error.code === "storage/unauthorized"
      ? "Storage no permite abrir el PDF con esta cuenta."
      : "No se pudo abrir el PDF. Comprueba la conexión y la configuración CORS del bucket.";
  } finally {
    actual.pdfOcupado = false;
    if (contexto === actual) mostrarPdf(mensaje);
  }
}

async function eliminarPdf(documento) {
  const actual = contexto;
  if (!actual?.pdfConsultado || actual.pdfOcupado || !actual.documentosPdf.includes(documento)) return;
  const { referencia, nombre, detalle } = documento;
  if (!window.confirm(`¿Eliminar “${nombre}” de este grupo?\n${detalle}`)) return;

  actual.pdfOcupado = true;
  mostrarPdf("Eliminando PDF…");
  let mensaje;
  try {
    await deleteObject(referencia);
    actual.documentosPdf = actual.documentosPdf.filter((item) =>
      item.referencia.fullPath !== referencia.fullPath);
    mensaje = `Se eliminó “${nombre}”.`;
  } catch (error) {
    if (error.code === "storage/object-not-found") {
      actual.documentosPdf = actual.documentosPdf.filter((item) =>
        item.referencia.fullPath !== referencia.fullPath);
      mensaje = `“${nombre}” ya se había eliminado.`;
    } else {
      mensaje = error.code === "storage/unauthorized"
        ? "Storage no permite eliminar PDFs con esta cuenta."
        : "No se pudo eliminar el PDF. Intenta nuevamente.";
    }
  } finally {
    actual.pdfOcupado = false;
    if (contexto === actual) mostrarPdf(mensaje);
  }
}

function hojaExcel() {
  if (!globalThis.XLSX) throw new Error("No se pudo cargar la herramienta de Excel. Recarga la página.");
  return globalThis.XLSX;
}

function descargarPlantilla() {
  const XLSX = hojaExcel();
  const libro = XLSX.utils.book_new();
  const hoja = XLSX.utils.aoa_to_sheet([COLUMNAS]);
  hoja["!cols"] = [{ wch: 24 }, { wch: 24 }, { wch: 18 }, { wch: 25 }];
  XLSX.utils.book_append_sheet(libro, hoja, "Assist Card");
  XLSX.writeFile(libro, "plantilla-assist-card.xlsx");
}

function revisarFilas(filas, actual) {
  const columnas = filas[0]?.map(clave) || [];
  const rutIdx = columnas.indexOf("rut");
  const codigoIdx = columnas.indexOf("codigo de asistencia");
  if (rutIdx < 0 || codigoIdx < 0 || columnas.lastIndexOf("rut") !== rutIdx ||
      columnas.lastIndexOf("codigo de asistencia") !== codigoIdx) {
    throw new Error("La primera fila debe incluir una columna RUT y una columna Código de asistencia.");
  }
  const registros = filas.slice(1).map((fila, i) => ({
    numero: i + 2,
    vacia: fila.every((valor) => !texto(valor)),
    rut: rutNormalizado(fila[rutIdx]),
    codigo: texto(fila[codigoIdx])
  })).filter((registro) => !registro.vacia);
  const repetidos = new Map();
  for (const registro of registros) agregarAlIndice(repetidos, registro.rut, registro);
  return registros.map((registro) => {
    const coincidencias = actual.porRut.get(registro.rut) || [];
    const pasajero = coincidencias[0];
    let problema = "";
    if (!registro.rut) problema = "RUT vacío o inválido";
    else if (repetidos.get(registro.rut).length > 1) problema = "RUT repetido en el Excel";
    else if (coincidencias.length > 1) problema = "RUT repetido en la nómina";
    else if (!pasajero) problema = "RUT sin coincidencia entre viajeros confirmados";
    else if (!registro.codigo || registro.codigo.length > 120) problema = "Código vacío o superior a 120 caracteres";
    return { ...registro, pasajero, problema };
  });
}

async function revisarExcel(archivo) {
  if (!archivo || proveedor($("compania").value) !== "assist_card") return;
  const actual = contexto;
  limpiarRevision();
  $("controles").disabled = true;
  mostrarEstado("Revisando Excel…");
  try {
    if (archivo.size > 5 * 1024 * 1024) throw new Error("El archivo supera los 5 MB.");
    const XLSX = hojaExcel();
    const libro = XLSX.read(await archivo.arrayBuffer(), { type: "array", sheetRows: 5002 });
    if (actual !== contexto) return;
    const hoja = libro.Sheets[libro.SheetNames[0]];
    if (!hoja) throw new Error("El Excel no contiene una hoja para importar.");
    const filas = XLSX.utils.sheet_to_json(hoja, { header: 1, defval: "", raw: false });
    if (filas.length > 5001) throw new Error("El Excel supera las 5.000 filas de datos.");
    const revision = revisarFilas(filas, actual);
    actual.revision = revision.filter((fila) => !fila.problema);
    const llaves = new Set(actual.revision.map((fila) => fila.pasajero.llave));
    const pendientes = actual.pasajeros.filter((pasajero) =>
      !llaves.has(pasajero.llave) && !codigoIndividual(pasajero)
    ).length;
    $("resumenExcel").textContent =
      `${llaves.size} coincidencias · ${revision.length - llaves.size} filas con observaciones · ${pendientes} viajeros seguirían pendientes.`;
    const lista = document.createDocumentFragment();
    for (const fila of revision) {
      const li = document.createElement("li");
      const anterior = fila.pasajero ? codigoIndividual(fila.pasajero) : "";
      li.textContent = fila.problema
        ? `Fila ${fila.numero} · ${fila.problema}`
        : `Fila ${fila.numero} · ${fila.pasajero.nombre} · ${fila.codigo}${anterior && anterior !== fila.codigo ? ` (reemplaza ${anterior})` : ""}`;
      lista.append(li);
    }
    $("detalleExcel").replaceChildren(lista);
    $("aplicar").disabled = !actual.revision.length;
    $("revision").hidden = false;
    mostrarEstado("");
  } finally {
    $("controles").disabled = false;
  }
}

async function guardar() {
  const actual = contexto;
  const compania = texto($("compania").value);
  const modalidad = proveedor(compania);
  if (!modalidad || compania.length > 120) throw new Error("Selecciona una compañía admitida.");
  const cambiaProveedor = Boolean(actual.proveedorGuardado && modalidad !== actual.proveedorGuardado);
  if (cambiaProveedor && actual.hayCodigos && !window.confirm(
    "Cambiar de compañía reemplazará los códigos de pasajeros guardados para la compañía anterior. Revisa si corresponde actualizar el código del coordinador. ¿Continuar?"
  )) return;

  const codigoGrupal = modalidad === "universal" ? texto($("codigoGrupal").value) : "";
  const individuales = modalidad === "assist_card"
    ? Object.fromEntries(Object.entries(actual.individuales).filter(([, codigo]) => codigo))
    : {};
  const codigoCoordinador = texto(actual.individuales[CLAVE_CODIGO_COORDINADOR]);
  if (codigoCoordinador) individuales[CLAVE_CODIGO_COORDINADOR] = codigoCoordinador;
  if (actual.revision.length) throw new Error("Aplica la vista previa del Excel antes de guardar o descártala.");
  $("controles").disabled = true;
  mostrarEstado("Guardando…");
  try {
    const vigentes = prepararPasajeros(await actual.manager.cargarNomina(actual.grupo)).pasajeros;
    if (actual !== contexto || auth.currentUser?.uid !== actual.uid) return;
    const firma = (pasajeros) => JSON.stringify(pasajeros.map((p) =>
      JSON.stringify([p.id, p.documento, p.llave])
    ).sort());
    if (firma(vigentes) !== firma(actual.pasajeros)) {
      throw new Error("La nómina cambió. Recarga la página para revisar los viajeros actuales.");
    }

    await runTransaction(db, async (tx) => {
      const gruposSnap = await Promise.all(actual.operativo.registros.map(({ ref }) => tx.get(ref)));
      const asistenciaSnap = await tx.get(actual.refAsistencia);
      const gruposCambiaron = actual.operativo.registros.some((registro, indice) => {
        const datosGrupo = gruposSnap[indice].data();
        return !datosGrupo || texto(datosGrupo.numeroNegocio) !== registro.numero ||
          texto(datosGrupo.anoViaje) !== actual.operativo.ano ||
          texto(datosGrupo.asistenciaEnViajes) !== registro.seguro;
      });
      if (gruposCambiaron || (asistenciaSnap.data()?.version || 0) !== actual.version) {
        throw new Error("El grupo o sus códigos cambiaron. Recarga la página antes de guardar.");
      }
      for (const { ref, seguro } of actual.operativo.registros) {
        if (compania !== seguro) tx.update(ref, { asistenciaEnViajes: compania });
      }
      tx.set(actual.refAsistencia, {
        proveedor: modalidad,
        codigoGrupal,
        individuales,
        actualizadoPor: actual.uid,
        actualizadoEn: serverTimestamp(),
        version: actual.version + 1
      });
    });
    if (actual !== contexto) return;
    actual.version += 1;
    for (const registro of actual.operativo.registros) registro.seguro = compania;
    actual.proveedorGuardado = modalidad;
    actual.hayCodigos = Boolean(codigoGrupal || Object.keys(individuales).some((clave) => clave !== CLAVE_CODIGO_COORDINADOR));
    actual.individuales = Object.assign(Object.create(null), individuales);
    $("seguroActual").textContent = descripcionSeguro(actual.operativo.registros);
    if (modalidad === "assist_card") $("codigoGrupal").value = "";
    renderizar();
    mostrarEstado("Asistencia médica guardada.");
  } finally {
    $("controles").disabled = false;
  }
}

function informarError(error) {
  mostrarEstado(error.message || "No se pudo completar la operación.", true);
}

let modalidadAnterior = "";
$("compania").addEventListener("input", () => {
  const modalidad = proveedor($("compania").value);
  if (modalidad !== modalidadAnterior) limpiarRevision();
  modalidadAnterior = modalidad;
  renderizar();
});
$("codigoGrupal").addEventListener("input", renderizar);
$("codigoCoordinador").addEventListener("input", (event) => {
  if (!contexto) return;
  contexto.individuales[CLAVE_CODIGO_COORDINADOR] = texto(event.target.value);
});
$("plantilla").addEventListener("click", () => {
  try { descargarPlantilla(); } catch (error) { informarError(error); }
});
$("excel").addEventListener("change", (event) => {
  revisarExcel(event.target.files[0]).catch(informarError);
});
$("descartar").addEventListener("click", limpiarRevision);
$("aplicar").addEventListener("click", () => {
  const total = contexto.revision.length;
  for (const fila of contexto.revision) contexto.individuales[fila.pasajero.llave] = fila.codigo;
  limpiarRevision();
  renderizar();
  mostrarEstado(`${total} códigos incorporados al formulario. Guarda para confirmar.`);
});
$("formulario").addEventListener("submit", (event) => {
  event.preventDefault();
  guardar().catch(informarError);
});

$("archivoPdf").addEventListener("change", () => mostrarPdf());
$("subirPdf").addEventListener("click", subirPdf);
$("revisarPdf").addEventListener("click", () => {
  if (contexto) void consultarPdf(contexto);
});

onAuthStateChanged(auth, async (user) => {
  contexto = null;
  $("formulario").hidden = true;
  $("archivoPdf").value = "";
  $("pasajeros").replaceChildren();
  $("grupo").textContent = "";
  $("controles").disabled = false;
  const revisionSesion = ++sesion;
  try {
    await iniciar(user, revisionSesion);
    if (revisionSesion === sesion) modalidadAnterior = proveedor($("compania").value);
  } catch (error) {
    if (revisionSesion === sesion) informarError(error);
  }
});
