import { camposPasajero, esPersonaViajeraConteo } from "./inscripciones-manager.js";
export const texto = valor => String(valor ?? "").trim();
export const clave = valor => texto(valor).normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
export const CLAVE_COORD = "coordinador_grupo";
export const COLECCION = "ventas_asistencia_medica";
export const LIMITE_PDF = 20 * 1024 * 1024;

export function proveedor(valor) {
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

export function prepararPasajeros(nomina) {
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


// Mismo criterio de resolución que gestion-asistencia.js, usando un índice anual.
export function resolverOperativo(grupo, indice) {
  const numero = texto(grupo.data?.numeroNegocio), ano = texto(grupo.data?.anoViaje);
  if (!numero || !ano) throw new Error("Nómina sin número de negocio o año.");
  const buscar = n => indice.get(n) || [];
  const exactos = buscar(numero);
  if (exactos.length > 1) throw new Error("Negocio operativo duplicado.");
  if (exactos.length === 1) return { idAsistencia: exactos[0].id, registros: exactos };
  if (!/^\d+(?:\s*-\s*\d+)+$/.test(numero)) throw new Error("Sin grupo operativo asociado.");
  const negocios = numero.split("-").map(texto);
  if (new Set(negocios).size !== negocios.length) throw new Error("Negocios repetidos en fusión.");
  const registros = negocios.map(n => {
    const items = buscar(n);
    if (items.length !== 1) throw new Error("Negocio "+n+" sin coincidencia operativa única.");
    return items[0];
  });
  return { idAsistencia: "fusion_"+ano+"_"+[...negocios].sort().join("-"), registros };
}

export function evaluar(grupo, nomina, operativo, data) {
  const { pasajeros } = prepararPasajeros(nomina);
  const companias = [...new Set(operativo.registros.map(g => texto(g.asistenciaEnViajes)))];
  const modalidad = companias.length === 1 ? proveedor(companias[0]) : "";
  const almacenado = texto(data?.proveedor);
  const conflicto = companias.length > 1 || Boolean(almacenado && almacenado !== modalidad);
  const individuales = data?.individuales || {};
  const total = pasajeros.length;
  const codigoGrupal = texto(data?.codigoGrupal);
  const conCodigo = conflicto ? 0 : modalidad === "universal" ? (codigoGrupal ? total : 0) :
    modalidad === "assist_card" ? pasajeros.filter(p => p.llave && texto(individuales[p.llave])).length : 0;
  const coord = Boolean(!conflicto && modalidad && texto(individuales[CLAVE_COORD]));
  return { total, conCodigo, coord, modalidad, compania: companias.filter(Boolean).join(" / "), conflicto,
    sinIdentificacion: pasajeros.filter(p => !p.llave).length,
    grupalPendiente: modalidad === "universal" && !codigoGrupal };
}
