import {
  collection, doc, getDoc, getDocs, query, where, limit,
  updateDoc, setDoc, serverTimestamp, deleteField
} from "https://www.gstatic.com/firebasejs/11.7.3/firebase-firestore.js";

import { construirEnlaceInscripcion, construirEnlaceNominaPublica } from "./enlaces-publicos.js";
const ALERTAS_INSCRIPCIONES_COLLECTION = "ventas_alertas_inscripciones";

export function crearInscripcionesManager({ db, usuario = {}, onChange = null } = {}) {
  if (!db) throw new Error("crearInscripcionesManager requiere db.");

  const cacheDetalle = new Map();
  const email = normalizarEmail(usuario.email || "");
  const rol = normalizar(usuario.rol || "");
  const nombreUsuario = [usuario.nombre, usuario.apellido].filter(Boolean).join(" ").trim() || email;

  function esAdminOSupervision() {
    return rol === "admin" || rol === "supervision";
  }

  function puedeAdministrarNomina() {
    return esAdminOSupervision() || rol === "registro" || [
      "yenny@raitrai.cl", "administracion@raitrai.cl", "raitrai@raitrai.cl",
      "giras@raitrai.cl", "sistemas@raitrai.cl"
    ].includes(email);
  }

  function puedeMarcarListaEsperaPagada() {
    return esAdminOSupervision() || [
      "yenny@raitrai.cl",
      "administracion@raitrai.cl",
      "raitrai@raitrai.cl",
      "sistemas@raitrai.cl"
    ].includes(email);
  }

  function puedeConfirmarIngresoOCupo() {
    return esAdminOSupervision() || rol === "registro" || [
      "yenny@raitrai.cl",
      "administracion@raitrai.cl",
      "raitrai@raitrai.cl",
      "giras@raitrai.cl",
      "sistemas@raitrai.cl"
    ].includes(email);
  }

  function puedeGestionarLinks(grupo = {}) {
    const estado = normalizar(
      grupo.estado || grupo.estadoComercial || ""
    ).trim();
  
    // Los links se administran solamente en grupos ganados.
    if (estado !== "ganada") {
      return false;
    }
  
    // Mantener los permisos administrativos actuales.
    if (puedeAdministrarNomina()) {
      return true;
    }
  
    // Permitir al vendedor gestionar los links de sus grupos.
    if (rol !== "vendedor") {
      return false;
    }
  
    const correoAsignado = normalizarEmail(
      grupo.vendedoraCorreo || ""
    );
  
    const vendedorAsignado = normalizarEmail(
      grupo.vendedora || ""
    );
  
    // Si existe un correo asignado, comprobarlo primero.
    if (correoAsignado) {
      return Boolean(email) && correoAsignado === email;
    }
  
    // Algunos grupos guardan el correo en "vendedora".
    if (vendedorAsignado.includes("@")) {
      return Boolean(email) && vendedorAsignado === email;
    }
  
    // Compatibilidad con grupos que solo guardan el nombre.
    const limpiarNombre = (valor) =>
      normalizar(valor || "")
        .replace(/\s+/g, " ")
        .trim();
  
    const nombreAsignado = limpiarNombre(grupo.vendedora);
  
    const nombreVendedor = limpiarNombre(
      [usuario.nombre, usuario.apellido]
        .filter(Boolean)
        .join(" ")
    );
  
    return Boolean(
      nombreAsignado &&
      nombreVendedor &&
      nombreAsignado === nombreVendedor
    );
  }

  async function resolverGrupo(id) {
    const valor = String(id || "").trim();
    if (!valor) return null;

    const directa = await getDoc(doc(db, "ventas_cotizaciones", valor));
    if (directa.exists()) return mapGrupo(directa);

    const snap = await getDocs(query(
      collection(db, "ventas_cotizaciones"),
      where("idGrupo", "==", valor),
      limit(1)
    ));
    if (snap.empty) return null;
    return mapGrupo(snap.docs[0]);
  }

  async function detectarOrigenNomina(grupoCtx) {
    const grupo = grupoCtx.data || {};
    const directo = normalizar(
      grupo.origenNomina || grupo.nominaOrigen || grupo.inscripcion?.origenNomina || ""
    ).replace(/\s+/g, "_");

    if (["sistema_pagos", "sistema_de_pagos"].includes(directo) ||
        grupo.sistemaPagos?.nominaImportada === true ||
        grupo.nominaImportadaPagos === true ||
        grupo.nominaImportadaSistemaPagos === true) return "sistema_pagos";

    try {
      const snap = await getDocs(query(
        collection(db, "ventas_cotizaciones", grupoCtx.docId, "inscripciones"),
        where("tipoInscripcion", "in", ["sistema_pagos", "sistema_de_pagos", "Sistema de Pagos"]),
        limit(1)
      ));
      return snap.empty ? "inscripcion_inicial" : "sistema_pagos";
    } catch {
      return "inscripcion_inicial";
    }
  }

  async function cargarNomina(
    grupoCtx,
    {
      completa = false
    } = {}
  ) {
    cacheDetalle.clear();
  
    if (!grupoCtx?.docId) {
      throw new Error(
        "No se pudo determinar el documento del grupo."
      );
    }
  
    const groupDocId =
      String(grupoCtx.docId);
  
    const resumenSnap =
      await getDocs(
        collection(
          db,
          "ventas_cotizaciones",
          groupDocId,
          "nomina_resumen"
        )
      );
  
    let items = [];
  
    if (
      !resumenSnap.empty &&
      !completa
    ) {
      items =
        resumenSnap.docs.map(
          (documento) => ({
            id: documento.id,
            ...documento.data(),
            esResumenNomina: true
          })
        );
    } else {
      const inscripcionesSnap =
        await getDocs(
          collection(
            db,
            "ventas_cotizaciones",
            groupDocId,
            "inscripciones"
          )
        );
  
      items =
        inscripcionesSnap.docs.map(
          (documento) => ({
            id: documento.id,
            ...documento.data(),
            esResumenNomina: false
          })
        );
    }
  
    return ordenarNomina(
      items.filter(noEliminada)
    );
  }

  async function cargarInscripcionCompleta(grupoCtx, id) {
    const key = `${grupoCtx.docId}:${id}`;
    if (cacheDetalle.has(key)) return cacheDetalle.get(key);
    const snap = await getDoc(doc(db, "ventas_cotizaciones", grupoCtx.docId, "inscripciones", String(id)));
    if (!snap.exists()) return null;
    const item = { id: snap.id, ...snap.data(), esResumenNomina: false };
    cacheDetalle.set(key, item);
    return item;
  }

  function obtenerEstadoFases(grupoCtx, origen = "inscripcion_inicial") {
    const g = grupoCtx.data || {};
    const fasePrincipal = normalizar(
      g.inscripcion?.faseActual || g.inscripcionEstado || g.inscripcion?.estado || g.faseInscripcion || ""
    );
    const principalActivo = g.inscripcionHabilitada === true && fasePrincipal !== "cerrada";
    const tokenPrincipal = texto(g.tokenInscripcion || g.inscripcion?.tokenActual);

    const nuevos = estadoSecundario(g.inscripcionNuevos, "nuevo_ingreso", "Nuevo ingreso");
    const listaEspera = estadoSecundario(g.inscripcionListaEspera, "lista_espera", "Lista de espera");
    const liberados = estadoSecundario(g.inscripcionLiberados, "liberados", "Cupos liberados");
    const tokenLiberados = texto(g.tokenInscripcionLiberados || liberados.token);

    return {
      origen,
      principal: {
        clave: origen === "sistema_pagos" ? "nomina_final" : "inscripcion_inicial",
        label: origen === "sistema_pagos" ? "Nómina final / ficha médica" : "Inscripción inicial",
        activo: principalActivo,
        fase: fasePrincipal,
        token: tokenPrincipal,
        link: principalActivo
          ? construirEnlaceInscripcion(grupoCtx.docId, fasePrincipal || "normal", tokenPrincipal)
          : ""
      },
      nuevos: {
        ...nuevos,
        link: construirEnlaceInscripcion(grupoCtx.docId, nuevos.clave, nuevos.token)
      },
      listaEspera: {
        ...listaEspera,
        link: construirEnlaceInscripcion(grupoCtx.docId, listaEspera.clave, listaEspera.token)
      },
      liberados: {
        ...liberados,
        activo: g.linkLiberadosActivo === true || liberados.activo,
        token: tokenLiberados,
        link: construirEnlaceInscripcion(grupoCtx.docId, liberados.clave, tokenLiberados)
      }
    };
  }

  function getLabelFaseHistorial(
    clave = ""
  ) {
    const labels = {
      inscripcion_inicial:
        "Inscripción inicial",
  
      nomina_final:
        "Nómina final / ficha médica",
  
      nuevo_ingreso:
        "Nuevo ingreso",
  
      lista_espera:
        "Lista de espera",
  
      liberados:
        "Cupos liberados"
    };
  
    return (
      labels[
        String(
          clave ||
          ""
        )
      ] ||
      String(
        clave ||
        ""
      )
        .replaceAll(
          "_",
          " "
        )
    );
  }

  async function abrirFase(
    grupoCtx,
    fase,
    {
      tienePolera =
        null
    } = {}
  ) {
    if (
      !puedeGestionarLinks(
        grupoCtx.data
      )
    ) {
      throw new Error(
        "No tienes permisos para gestionar links de este grupo."
      );
    }
  
    const clave =
      normalizar(
        fase
      ).replace(
        /\s+/g,
        "_"
      );
  
    const token =
      generarToken();
  
    const link = construirEnlaceInscripcion(grupoCtx.docId, clave, token);
  
    const auditoria = {
      actualizadoPor:
        nombreUsuario,
  
      actualizadoPorCorreo:
        email,
  
      actualizadoAt:
        serverTimestamp()
    };
  
    const patch =
      {};
  
    if (
      tienePolera !==
      null
    ) {
      patch[
        "elementosIncluidos.polera"
      ] =
        tienePolera ===
        true;
  
      patch[
        "elementosIncluidos.actualizadoPor"
      ] =
        nombreUsuario;
  
      patch[
        "elementosIncluidos.actualizadoPorCorreo"
      ] =
        email;
  
      patch[
        "elementosIncluidos.actualizadoAt"
      ] =
        serverTimestamp();
    }
  
    if (
      clave ===
        "inscripcion_inicial" ||
      clave ===
        "nomina_final"
    ) {
      Object.assign(
        patch,
        {
          inscripcionHabilitada:
            true,
  
          tokenInscripcion:
            token,
  
          linkInscripcion:
            link,
  
          inscripcionEstado:
            clave,
  
          "inscripcion.faseActual":
            clave,
  
          "inscripcion.tokenActual":
            token,
  
          "inscripcion.linkActual":
            link,
  
          "inscripcion.abiertaAt":
            serverTimestamp(),
  
          "inscripcion.abiertaPor":
            nombreUsuario,
  
          "inscripcion.abiertaPorCorreo":
            email
        }
      );
    } else {
      const campo =
        campoFase(
          clave
        );
  
      Object.assign(
        patch,
        {
          [`${campo}.activo`]:
            true,
  
          [`${campo}.tokenActual`]:
            token,
  
          [`${campo}.linkActual`]:
            link,
  
          [`${campo}.abiertoAt`]:
            serverTimestamp(),
  
          [`${campo}.abiertoPor`]:
            nombreUsuario,
  
          [`${campo}.abiertoPorCorreo`]:
            email
        }
      );
  
      if (
        clave ===
        "liberados"
      ) {
        patch.linkLiberadosActivo =
          true;
  
        patch.tokenInscripcionLiberados =
          token;
      }
    }
  
    Object.assign(
      patch,
      auditoria
    );
  
    await updateDoc(
      doc(
        db,
        "ventas_cotizaciones",
        grupoCtx.docId
      ),
      patch
    );
  
    await registrarEventoNomina(
      grupoCtx,
      {
        tipoMovimiento:
          "fase_abierta",
  
        titulo:
          "Link de inscripción abierto",
  
        mensaje:
          `${nombreUsuario} abrió ${getLabelFaseHistorial(
            clave
          )}.`,
  
        metadata: {
          fase:
            clave
        },
  
        registrarIndividual:
          false
      }
    );
  
    await notificarCambio(
      grupoCtx,
      "fase_abierta",
      {
        fase:
          clave,
        link
      }
    );
  
    return {
      token,
      link
    };
  }

  async function cerrarFase(
    grupoCtx,
    fase
  ) {
    if (
      !puedeGestionarLinks(
        grupoCtx.data
      )
    ) {
      throw new Error(
        "No tienes permisos para gestionar links de este grupo."
      );
    }
  
    const clave =
      normalizar(
        fase
      ).replace(
        /\s+/g,
        "_"
      );
  
    const patch = {
      actualizadoPor:
        nombreUsuario,
  
      actualizadoPorCorreo:
        email,
  
      actualizadoAt:
        serverTimestamp()
    };
  
    if (
      clave ===
        "inscripcion_inicial" ||
      clave ===
        "nomina_final"
    ) {
      Object.assign(
        patch,
        {
          inscripcionHabilitada:
            false,
  
          inscripcionEstado:
            "cerrada",
  
          "inscripcion.faseActual":
            "cerrada",
  
          "inscripcion.cerradaAt":
            serverTimestamp(),
  
          "inscripcion.cerradaPor":
            nombreUsuario,
  
          "inscripcion.cerradaPorCorreo":
            email,
  
          [`inscripcion.fasesCerradas.${clave}`]:
            true
        }
      );
    } else {
      const campo =
        campoFase(
          clave
        );
  
      Object.assign(
        patch,
        {
          [`${campo}.activo`]:
            false,
  
          [`${campo}.cerradoAt`]:
            serverTimestamp(),
  
          [`${campo}.cerradoPor`]:
            nombreUsuario,
  
          [`${campo}.cerradoPorCorreo`]:
            email
        }
      );
  
      if (
        clave ===
        "liberados"
      ) {
        patch.linkLiberadosActivo =
          false;
      }
    }
  
    await updateDoc(
      doc(
        db,
        "ventas_cotizaciones",
        grupoCtx.docId
      ),
      patch
    );
  
    await registrarEventoNomina(
      grupoCtx,
      {
        tipoMovimiento:
          "fase_cerrada",
  
        titulo:
          "Link de inscripción cerrado",
  
        mensaje:
          `${nombreUsuario} cerró ${getLabelFaseHistorial(
            clave
          )}.`,
  
        metadata: {
          fase:
            clave
        },
  
        registrarIndividual:
          false
      }
    );
  
    await notificarCambio(
      grupoCtx,
      "fase_cerrada",
      {
        fase:
          clave
      }
    );
  }

  async function marcarCargadoPagos(grupoCtx, valor = true) {
    if (!puedeAdministrarNomina()) throw new Error("No tienes permisos para marcar cargado a pagos.");
    await updateDoc(doc(db, "ventas_cotizaciones", grupoCtx.docId), {
      nominaCargadaPagos: valor === true,
      nominaCargadaPagosAt: valor ? serverTimestamp() : deleteField(),
      nominaCargadaPagosPor: valor ? nombreUsuario : deleteField(),
      nominaCargadaPagosPorCorreo: valor ? email : deleteField(),
      actualizadoAt: serverTimestamp()
    });
    await notificarCambio(grupoCtx, "nomina_cargada_pagos", { valor: valor === true });
  }

  async function actualizarPasajero(grupoCtx, id, cambios = {}) {
    if (!puedeAdministrarNomina()) throw new Error("No tienes permisos para editar la nómina.");
    const permitidos = ["estado", "anulado", "correo", "telefono", "tipoInscripcion", "fichaCompleta"];
    const patch = {};
    for (const key of permitidos) if (Object.prototype.hasOwnProperty.call(cambios, key)) patch[key] = cambios[key];
    patch.actualizadoAt = serverTimestamp();
    patch.actualizadoPor = nombreUsuario;
    patch.actualizadoPorCorreo = email;
    await updateDoc(doc(db, "ventas_cotizaciones", grupoCtx.docId, "inscripciones", String(id)), patch);
    cacheDetalle.delete(`${grupoCtx.docId}:${id}`);
    await notificarCambio(grupoCtx, "pasajero_actualizado", { inscripcionId: String(id), campos: Object.keys(patch) });
  }

  const CAMPOS_EDITABLES_NOMINA = new Set([
    "identificacion.documento",
    "identificacion.rutCompleto",
  
    "identificacion.nombres",
    "identificacion.primerApellido",
    "identificacion.segundoApellido",
    "identificacion.fechaNacimiento",
    "identificacion.nacionalidad",
    "identificacion.genero",
  
    "tipoViajante",
    "tipoParticipacion",
  
    /*
      RESPONSABLE PRINCIPAL
    */
    "contactoPrincipal.nombre",
    "contactoPrincipal.relacion",
    "contactoPrincipal.relacionBase",
    "contactoPrincipal.correo",
    "contactoPrincipal.celular",
    "contactoPrincipal.telefono",
  
    /*
      RESPONSABLE SECUNDARIO
    */
    "contactoSecundario.aplica",
    "contactoSecundario.nombre",
    "contactoSecundario.relacion",
    "contactoSecundario.relacionBase",
    "contactoSecundario.correo",
    "contactoSecundario.celular",
    "contactoSecundario.telefono"
  ]);

  const CAMPOS_CRITICOS_SISTEMA_PAGOS = new Set([
    /*
      IDENTIDAD DEL PASAJERO
    */
    "identificacion.documento",
    "identificacion.rutCompleto",
  
    "identificacion.nombres",
    "identificacion.primerApellido",
    "identificacion.segundoApellido",
    "identificacion.fechaNacimiento",
    "identificacion.nacionalidad",
    "identificacion.genero",
  
    "tipoViajante",
    "tipoParticipacion",
  
    /*
      RESPONSABLE PRINCIPAL
    */
    "contactoPrincipal.nombre",
    "contactoPrincipal.relacion",
    "contactoPrincipal.relacionBase",
    "contactoPrincipal.correo",
    "contactoPrincipal.celular",
    "contactoPrincipal.telefono",
  
    /*
      RESPONSABLE SECUNDARIO
    */
    "contactoSecundario.aplica",
    "contactoSecundario.nombre",
    "contactoSecundario.relacion",
    "contactoSecundario.relacionBase",
    "contactoSecundario.correo",
    "contactoSecundario.celular",
    "contactoSecundario.telefono"
  ]);

  function getByPathManager(
    object = {},
    path = ""
  ) {
    return String(path || "")
      .split(".")
      .reduce(
        (current, key) =>
          current?.[key],
        object
      );
  }

  function valoresIgualesManager(
    anterior,
    nuevo
  ) {
    return JSON.stringify(
      anterior ?? ""
    ) === JSON.stringify(
      nuevo ?? ""
    );
  }

  function getNombrePasajeroManager(
    item = {}
  ) {
    return [
      nombres(item),
      apellidos(item)
    ]
      .filter(Boolean)
      .join(" ")
      .trim() ||
      "Pasajero";
  }

  function getFechaHistorialMs(
    value
  ) {
    if (!value) {
      return 0;
    }
  
    if (
      typeof value?.toDate ===
      "function"
    ) {
      return value
        .toDate()
        .getTime();
    }
  
    if (
      typeof value ===
        "object" &&
      typeof value.seconds ===
        "number"
    ) {
      return value.seconds *
        1000;
    }
  
    const date =
      new Date(
        value
      );
  
    return Number.isNaN(
      date.getTime()
    )
      ? 0
      : date.getTime();
  }
  
  
  function getAliasGrupoManager(
    grupoCtx = {}
  ) {
    return texto(
      grupoCtx?.data?.aliasGrupo ||
      grupoCtx?.data?.nombreGrupo ||
      grupoCtx?.data?.colegio ||
      grupoCtx?.groupId ||
      grupoCtx?.docId ||
      ""
    );
  }
  
  
  async function registrarEventoNomina(
    grupoCtx,
    {
      inscripcion = null,
  
      tipoMovimiento =
        "movimiento_nomina",
  
      titulo =
        "Movimiento de nómina",
  
      mensaje =
        "",
  
      motivo =
        "",
  
      cambios =
        [],
  
      origen =
        "gestion_nomina",
  
      metadata =
        {},
  
      registrarIndividual =
        true
    } = {}
  ) {
    if (
      !grupoCtx?.docId
    ) {
      throw new Error(
        "No se pudo determinar el grupo para registrar el historial."
      );
    }
  
    const inscripcionId =
      String(
        inscripcion?.id ||
        ""
      ).trim();
  
    const nombreCompleto =
      inscripcion
        ? getNombrePasajeroManager(
            inscripcion
          )
        : "";
  
    const documentoPasajero =
      inscripcion
        ? documento(
            inscripcion
          )
        : "";
  
    const cambiosSeguros =
      Array.isArray(
        cambios
      )
        ? cambios
        : [];
  
    const metadataBase = {
      inscripcionId,
      documento:
        documentoPasajero,
      nombreCompleto,
      motivo:
        texto(
          motivo
        ),
      origen:
        texto(
          origen
        ),
      cambios:
        cambiosSeguros,
      ...(
        metadata ||
        {}
      )
    };
  
    const eventoBase = {
      idGrupo:
        String(
          grupoCtx.groupId ||
          grupoCtx.docId ||
          ""
        ),
  
      groupDocId:
        String(
          grupoCtx.docId ||
          ""
        ),
  
      aliasGrupo:
        getAliasGrupoManager(
          grupoCtx
        ),
  
      tipoMovimiento:
        texto(
          tipoMovimiento
        ),
  
      modulo:
        "nomina",
  
      titulo:
        texto(
          titulo
        ),
  
      mensaje:
        texto(
          mensaje
        ),
  
      motivo:
        texto(
          motivo
        ),
  
      cambios:
        cambiosSeguros,
  
      metadata:
        metadataBase,
  
      fecha:
        serverTimestamp(),
  
      creadoPor:
        nombreUsuario,
  
      creadoPorCorreo:
        email
    };
  
    /*
      1. HISTORIAL DE NÓMINA DEL GRUPO
    */
    await setDoc(
      doc(
        collection(
          db,
          "ventas_cotizaciones",
          String(
            grupoCtx.docId
          ),
          "historial_nomina"
        )
      ),
      eventoBase
    );
  
    /*
      2. HISTORIAL INDIVIDUAL DEL PASAJERO
  
      Solo se crea cuando el movimiento pertenece
      concretamente a una inscripción.
    */
    if (
      registrarIndividual ===
        true &&
      inscripcionId
    ) {
      await setDoc(
        doc(
          collection(
            db,
            "ventas_cotizaciones",
            String(
              grupoCtx.docId
            ),
            "inscripciones",
            inscripcionId,
            "historial_nomina"
          )
        ),
        {
          tipoMovimiento:
            texto(
              tipoMovimiento
            ),
  
          titulo:
            texto(
              titulo
            ),
  
          mensaje:
            texto(
              mensaje
            ),
  
          motivo:
            texto(
              motivo
            ),
  
          cambios:
            cambiosSeguros,
  
          metadata:
            metadataBase,
  
          origen:
            texto(
              origen
            ),
  
          fecha:
            serverTimestamp(),
  
          usuarioNombre:
            nombreUsuario,
  
          usuarioCorreo:
            email
        }
      );
    }
  
    /*
      3. HISTORIAL GENERAL DEL GRUPO
  
      grupo.js ya trabaja con ventas_historial.
    */
    await setDoc(
      doc(
        collection(
          db,
          "ventas_historial"
        )
      ),
      eventoBase
    );
  
    return true;
  }
  
  
  async function registrarHistorialNominaPasajero(
    grupoCtx,
    inscripcion,
    {
      motivo = "",
      cambios = [],
      tipoMovimiento =
        "edicion_nomina_inscripcion",
      titulo =
        "Edición de nómina",
      origen =
        "gestion_nomina"
    } = {}
  ) {
    const nombre =
      getNombrePasajeroManager(
        inscripcion
      );
  
    return registrarEventoNomina(
      grupoCtx,
      {
        inscripcion,
  
        tipoMovimiento,
  
        titulo,
  
        mensaje:
          `${nombreUsuario} modificó la nómina de ${nombre}.`,
  
        motivo,
  
        cambios,
  
        origen
      }
    );
  }

  async function guardarAlertaCambioDatosCriticos(
    grupoCtx,
    inscripcion,
    cambios = [],
    {
      origen =
        "gestion_nomina",
      motivo =
        ""
    } = {}
  ) {
    const cambiosCriticos =
      cambios.filter(
        (cambio) =>
          CAMPOS_CRITICOS_SISTEMA_PAGOS.has(
            String(
              cambio?.campo ||
              ""
            )
          )
      );

    if (!cambiosCriticos.length) {
      return false;
    }

    const inscripcionId =
      String(
        inscripcion?.id ||
        ""
      ).trim();

    if (!inscripcionId) {
      return false;
    }

    /*
      Usamos un ID distinto a las alertas de
      Nuevo ingreso / Lista de espera para no
      sobrescribirlas.
    */
    const alertaId =
      `${String(
        grupoCtx.docId ||
        grupoCtx.groupId ||
        ""
      )}_${inscripcionId}_cambio_datos_criticos`;

    await setDoc(
      doc(
        db,
        ALERTAS_INSCRIPCIONES_COLLECTION,
        alertaId
      ),
      {
        activa:
          true,

        resuelta:
          false,

        tipoAlerta:
          "cambio_datos_criticos",

        requiereActualizarSistemaPagos:
          true,

        idGrupo:
          String(
            grupoCtx.groupId ||
            ""
          ),

        groupDocId:
          String(
            grupoCtx.docId ||
            ""
          ),

        inscripcionId,

        anoViaje:
          grupoCtx?.data?.anoViaje ||
          "",

        colegio:
          texto(
            grupoCtx?.data?.colegio
          ),

        curso:
          texto(
            grupoCtx?.data?.curso
          ),

        aliasGrupo:
          texto(
            grupoCtx?.data?.aliasGrupo ||
            grupoCtx?.data?.nombreGrupo ||
            grupoCtx?.data?.colegio
          ),

        numeroNegocio:
          texto(
            grupoCtx?.data?.numeroNegocio
          ),

        vendedora:
          texto(
            grupoCtx?.data?.vendedora ||
            grupoCtx?.data?.vendedoraCorreo
          ),

        vendedoraCorreo:
          normalizarEmail(
            grupoCtx?.data?.vendedoraCorreo ||
            ""
          ),

        documento:
          documento(
            inscripcion
          ),

        nombreParticipante:
          getNombrePasajeroManager(
            inscripcion
          ),

        nombreResponsable:
          texto(
            getByPathManager(
              inscripcion,
              "contactoPrincipal.nombre"
            )
          ),

        correoResponsable:
          normalizarEmail(
            getByPathManager(
              inscripcion,
              "contactoPrincipal.correo"
            )
          ),

        telefonoResponsable:
          texto(
            getByPathManager(
              inscripcion,
              "contactoPrincipal.celular"
            ) ||
            getByPathManager(
              inscripcion,
              "contactoPrincipal.telefono"
            )
          ),

        cambios:
          cambiosCriticos,

        motivo:
          texto(motivo),

        origen:
          texto(origen),

        actualizadoAt:
          serverTimestamp(),

        actualizadoPor:
          nombreUsuario,

        actualizadoPorCorreo:
          email
      },
      {
        merge:
          true
      }
    );

    return true;
  }

    /* =========================================================
     SINCRONIZACIÓN NOMBRE NÓMINA PÚBLICA
     
     IMPORTANTE:
     - SOLO corrige nombres y apellidos.
     - NO modifica fecha de inscripción.
     - NO modifica RUT.
     - NO modifica correos.
     - NO modifica teléfonos.
     - NO modifica ficha médica.
     - NO modifica estados.
  ========================================================= */

  function normalizarRutPublicoManager(
    value = ""
  ) {
    return String(
      value ||
      ""
    )
      .toUpperCase()
      .replace(/\./g, "")
      .replace(/-/g, "")
      .replace(/\s+/g, "")
      .trim();
  }

  function normalizarNombrePublicoManager(
    value = ""
  ) {
    return String(
      value ||
      ""
    )
      .normalize("NFD")
      .replace(
        /[\u0300-\u036f]/g,
        ""
      )
      .replace(
        /[\u200B-\u200D\uFEFF]/g,
        ""
      )
      .replace(
        /[^\p{L}\p{N}]+/gu,
        " "
      )
      .toUpperCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  function getRutPublicoManager(
    item = {}
  ) {
    const identificacion =
      item.identificacion ||
      {};

    const documentoPublico =
      identificacion.documentoNormalizado ||
      identificacion.rut ||
      identificacion.rutCompleto ||
      identificacion.documento ||
      [
        identificacion.rutNumero,
        identificacion.rutDv
      ]
        .filter(Boolean)
        .join("-") ||
      item.documentoNormalizado ||
      item.rut ||
      item.documento ||
      "";

    return normalizarRutPublicoManager(
      documentoPublico
    );
  }

  function getPartesNombreManager(
    item = {}
  ) {
    const identificacion =
      item.identificacion ||
      {};

    const nombres =
      texto(
        identificacion.nombres ||
        item.nombres ||
        ""
      );

    const primerApellido =
      texto(
        identificacion.primerApellido ||
        item.primerApellido ||
        ""
      );

    const segundoApellido =
      texto(
        identificacion.segundoApellido ||
        item.segundoApellido ||
        ""
      );

    const nombreCompleto =
      [
        nombres,
        primerApellido,
        segundoApellido
      ]
        .filter(Boolean)
        .join(" ")
        .trim();

    return {
      nombres,
      primerApellido,
      segundoApellido,
      nombreCompleto
    };
  }

  function getNombrePublicoManager(
    item = {}
  ) {
    const identificacion =
      item.identificacion ||
      {};

    return texto(
      [
        identificacion.nombres ||
          item.nombres,
        identificacion.primerApellido ||
          item.primerApellido,
        identificacion.segundoApellido ||
          item.segundoApellido
      ]
        .filter(Boolean)
        .join(" ") ||
      identificacion.nombreCompleto ||
      item.nombreCompleto ||
      item.nombre ||
      item.pasajero ||
      ""
    );
  }

  async function sincronizarNombreNominaPublica(
    grupoCtx,
    itemAnterior,
    itemActualizado,
    cambios = []
  ) {
    const cambioNombre =
      cambios.some(
        (cambio) =>
          [
            "identificacion.nombres",
            "identificacion.primerApellido",
            "identificacion.segundoApellido"
          ].includes(
            String(
              cambio?.campo ||
              ""
            )
          )
      );

    /*
      Si no cambiaron nombres o apellidos,
      NO consultamos ni tocamos la colección pública.
    */
    if (!cambioNombre) {
      return {
        estado:
          "no_aplica"
      };
    }

    const groupDocId =
      String(
        grupoCtx?.docId ||
        ""
      ).trim();

    if (!groupDocId) {
      return {
        estado:
          "sin_grupo"
      };
    }

    const rutAnterior =
      normalizarRutPublicoManager(
        documento(
          itemAnterior
        )
      );

    const rutActual =
      normalizarRutPublicoManager(
        documento(
          itemActualizado
        )
      );

    const nombreAnterior =
      normalizarNombrePublicoManager(
        getNombrePasajeroManager(
          itemAnterior
        )
      );

    const partesNuevas =
      getPartesNombreManager(
        itemActualizado
      );

    const publicaSnap =
      await getDocs(
        query(
          collection(
            db,
            "inscripciones_pendientes_publicas"
          ),
          where(
            "idGrupo",
            "==",
            groupDocId
          )
        )
      );

    const candidatosActivos =
      publicaSnap.docs
        .map(
          (documentoPublico) => ({
            ref:
              documentoPublico.ref,

            id:
              documentoPublico.id,

            data:
              documentoPublico.data() ||
              {}
          })
        )
        .filter(
          (registro) => {
            const estado =
              normalizar(
                registro.data?.estado ||
                ""
              );

            const privacidad =
              normalizar(
                registro.data
                  ?.payload
                  ?.privacidad
                  ?.estado ||
                ""
              );

            return (
              estado !==
                "eliminada_logica" &&
              privacidad !==
                "eliminada_logica" &&
              privacidad !==
                "archivada"
            );
          }
        );

    /*
      =====================================================
      PRIMER CRITERIO: RUT

      Usamos RUT solo para ENCONTRAR.
      NO lo escribimos ni modificamos.
      =====================================================
    */
    let coincidencias =
      candidatosActivos.filter(
        (registro) => {
          const payload =
            registro.data
              ?.payload ||
            {};

          const rutPayload =
            getRutPublicoManager(
              payload
            );
          
          const rutDocumentoPublico =
            normalizarRutPublicoManager(
              registro.id
            );
          
          const rutsPublicos =
            new Set(
              [
                rutPayload,
                rutDocumentoPublico
              ]
                .filter(Boolean)
            );
          
          return (
            (
              rutAnterior &&
              rutsPublicos.has(
                rutAnterior
              )
            ) ||
            (
              rutActual &&
              rutsPublicos.has(
                rutActual
              )
            )
          );
        }
      );

    /*
      =====================================================
      RESPALDO: NOMBRE ANTERIOR

      Solo se usa cuando por RUT no encontramos nada.
      =====================================================
    */
    if (
      coincidencias.length ===
        0 &&
      nombreAnterior
    ) {
      coincidencias =
        candidatosActivos.filter(
          (registro) => {
            const payload =
              registro.data
                ?.payload ||
              {};

            const nombrePublico =
              normalizarNombrePublicoManager(
                getNombrePublicoManager(
                  payload
                )
              );

            return (
              nombrePublico &&
              nombrePublico ===
                nombreAnterior
            );
          }
        );
    }

    /*
      CERO candidatos:
      no hacemos una actualización peligrosa.
    */
    if (
      coincidencias.length ===
      0
    ) {
      console.warn(
        "[inscripciones-manager] No se encontró registro público para sincronizar nombre.",
        {
          groupDocId,
          inscripcionId:
            itemActualizado?.id ||
            "",
          rutAnterior,
          rutActual,
          nombreAnterior,
          nombreNuevo:
            partesNuevas
              .nombreCompleto
        }
      );

      return {
        estado:
          "no_encontrado"
      };
    }

    /*
      MÁS DE UNO:
      tampoco modificamos automáticamente.
    */
    if (
      coincidencias.length >
      1
    ) {
      console.warn(
        "[inscripciones-manager] Coincidencia pública ambigua. No se modificó nada.",
        {
          groupDocId,
          inscripcionId:
            itemActualizado?.id ||
            "",
          candidatos:
            coincidencias.map(
              (registro) =>
                registro.id
            )
        }
      );

      return {
        estado:
          "ambiguo",

        candidatos:
          coincidencias.length
      };
    }

    const registroPublico =
      coincidencias[0];

    /*
      =====================================================
      ÚNICA ESCRITURA PERMITIDA

      SOLO:
      - nombres
      - primer apellido
      - segundo apellido
      - nombreCompleto

      NO SE TOCA NADA MÁS.
      =====================================================
    */
    await updateDoc(
      registroPublico.ref,
      {
        "payload.identificacion.nombres":
          partesNuevas.nombres,

        "payload.identificacion.primerApellido":
          partesNuevas.primerApellido,

        "payload.identificacion.segundoApellido":
          partesNuevas.segundoApellido,

        "payload.identificacion.nombreCompleto":
          partesNuevas.nombreCompleto
      }
    );

    console.log(
      "✅ [NÓMINA PÚBLICA] Nombre sincronizado",
      {
        groupDocId,
        inscripcionId:
          itemActualizado?.id ||
          "",
        idPublico:
          registroPublico.id,
        anterior:
          getNombrePasajeroManager(
            itemAnterior
          ),
        nuevo:
          partesNuevas
            .nombreCompleto
      }
    );

    return {
      estado:
        "actualizado",

      idPublico:
        registroPublico.id
    };
  }

  async function actualizarDatosNomina(
    grupoCtx,
    inscripcionId,
    valores = {},
    motivo = ""
  ) {
    if (!puedeAdministrarNomina()) {
      throw new Error(
        "No tienes permisos para editar la nómina."
      );
    }

    const motivoLimpio =
      texto(
        motivo
      );

    if (!motivoLimpio) {
      throw new Error(
        "Debes indicar el motivo de la modificación."
      );
    }

    const item =
      await cargarInscripcionCompleta(
        grupoCtx,
        inscripcionId
      );

    if (!item) {
      throw new Error(
        "No se encontró la inscripción seleccionada."
      );
    }

    const patch =
      {};

    const cambios =
      [];

    for (
      const [
        path,
        nuevoValor
      ]
      of Object.entries(
        valores ||
        {}
      )
    ) {
      if (
        !CAMPOS_EDITABLES_NOMINA.has(
          path
        )
      ) {
        console.warn(
          "[inscripciones-manager] Campo de nómina rechazado:",
          path
        );

        continue;
      }

      const anterior =
        getByPathManager(
          item,
          path
        );

      if (
        valoresIgualesManager(
          anterior,
          nuevoValor
        )
      ) {
        continue;
      }

      patch[path] =
        nuevoValor;

      cambios.push({
        campo:
          path,

        anterior:
          anterior ?? "",

        nuevo:
          nuevoValor ?? ""
      });
    }

    if (!cambios.length) {
      return {
        ok:
          true,

        sinCambios:
          true,

        cambios:
          [],

        sincronizacionPublica: {
          estado:
            "no_aplica"
        }
      };
    }

    /*
      Si cambió nombre o apellidos,
      mantenemos nombreCompleto consistente.

      IMPORTANTE:
      solamente actualizamos esta ruta puntual.
      NO reemplazamos identificacion completa.
    */
    const cambiaNombre =
      [
        "identificacion.nombres",
        "identificacion.primerApellido",
        "identificacion.segundoApellido"
      ].some(
        (path) =>
          Object.prototype
            .hasOwnProperty
            .call(
              patch,
              path
            )
      );

    if (cambiaNombre) {
      const nuevosNombres =
        patch[
          "identificacion.nombres"
        ] ??
        getByPathManager(
          item,
          "identificacion.nombres"
        ) ??
        "";

      const nuevoApellido1 =
        patch[
          "identificacion.primerApellido"
        ] ??
        getByPathManager(
          item,
          "identificacion.primerApellido"
        ) ??
        "";

      const nuevoApellido2 =
        patch[
          "identificacion.segundoApellido"
        ] ??
        getByPathManager(
          item,
          "identificacion.segundoApellido"
        ) ??
        "";

      patch[
        "identificacion.nombreCompleto"
      ] =
        [
          nuevosNombres,
          nuevoApellido1,
          nuevoApellido2
        ]
          .filter(Boolean)
          .join(" ")
          .trim();
    }

    patch[
      "auditoriaNomina.actualizadoAt"
    ] =
      serverTimestamp();

    patch[
      "auditoriaNomina.actualizadoPor"
    ] =
      nombreUsuario;

    patch[
      "auditoriaNomina.actualizadoPorCorreo"
    ] =
      email;

    patch[
      "auditoriaNomina.motivoUltimoCambio"
    ] =
      motivoLimpio;

    patch[
      "auditoriaNomina.version"
    ] =
      Number(
        item?.auditoriaNomina
          ?.version ||
        0
      ) + 1;

    patch.actualizadoAt =
      serverTimestamp();

    patch.actualizadoPor =
      nombreUsuario;

    patch.actualizadoPorCorreo =
      email;

    const inscripcionRef =
      doc(
        db,
        "ventas_cotizaciones",
        String(
          grupoCtx.docId
        ),
        "inscripciones",
        String(
          inscripcionId
        )
      );

    /*
      1. GUARDAMOS PRIMERO LA FUENTE OFICIAL.
    */
    await updateDoc(
      inscripcionRef,
      patch
    );

    /*
      Reconstruimos localmente el objeto nuevo
      para historial, alertas y sincronización pública.
    */
    const itemActualizado = {
      ...item
    };

    for (
      const [
        path,
        value
      ]
      of Object.entries(
        patch
      )
    ) {
      if (
        path.includes(".") &&
        typeof value !==
          "object"
      ) {
        const partes =
          path.split(".");

        let destino =
          itemActualizado;

        for (
          let i = 0;
          i <
          partes.length - 1;
          i += 1
        ) {
          const key =
            partes[i];

          destino[key] = {
            ...(
              destino[key] ||
              {}
            )
          };

          destino =
            destino[key];
        }

        destino[
          partes[
            partes.length - 1
          ]
        ] =
          value;
      }
    }

    /*
      2. SI CAMBIÓ NOMBRE/APELLIDOS,
         SINCRONIZAMOS SOLO EL NOMBRE PÚBLICO.

      Si existe un problema de coincidencia,
      la inscripción oficial YA quedó correctamente
      guardada y devolvemos el estado para advertir
      al usuario.
    */
    let sincronizacionPublica = {
      estado:
        "no_aplica"
    };

    if (cambiaNombre) {
      try {
        sincronizacionPublica =
          await sincronizarNombreNominaPublica(
            grupoCtx,
            item,
            itemActualizado,
            cambios
          );
      } catch (error) {
        console.error(
          "[inscripciones-manager] Error sincronizando nombre público",
          error
        );

        sincronizacionPublica = {
          estado:
            "error",

          mensaje:
            error?.message ||
            "Error desconocido"
        };
      }
    }

    await registrarHistorialNominaPasajero(
      grupoCtx,
      itemActualizado,
      {
        motivo:
          motivoLimpio,

        cambios,

        origen:
          "gestion_nomina",

        tipoMovimiento:
          "edicion_nomina_inscripcion",

        titulo:
          "Edición de nómina"
      }
    );

    await guardarAlertaCambioDatosCriticos(
      grupoCtx,
      itemActualizado,
      cambios,
      {
        origen:
          "gestion_nomina",

        motivo:
          motivoLimpio
      }
    );

    cacheDetalle.delete(
      `${grupoCtx.docId}:${inscripcionId}`
    );

    await notificarCambio(
      grupoCtx,
      "edicion_nomina_inscripcion",
      {
        inscripcionId:
          String(
            inscripcionId
          ),

        motivo:
          motivoLimpio,

        campos:
          cambios.map(
            (item) =>
              item.campo
          ),

        sincronizacionPublica:
          sincronizacionPublica
            ?.estado ||
          "no_aplica"
      }
    );

    return {
      ok:
        true,

      sinCambios:
        false,

      cambios,

      sincronizacionPublica
    };
  }

  async function archivarPasajero(
    grupoCtx,
    inscripcionId,
    motivo = ""
  ) {
    if (!puedeAdministrarNomina()) {
      throw new Error(
        "No tienes permisos para archivar pasajeros."
      );
    }

    const motivoLimpio =
      texto(
        motivo
      );

    if (!motivoLimpio) {
      throw new Error(
        "Debes indicar por qué se archivará al pasajero."
      );
    }

    const item =
      await cargarInscripcionCompleta(
        grupoCtx,
        inscripcionId
      );

    if (!item) {
      throw new Error(
        "No se encontró la inscripción seleccionada."
      );
    }

    const estadoAnterior =
      texto(
        item?.privacidad?.estado
      );

    const inscripcionRef =
      doc(
        db,
        "ventas_cotizaciones",
        String(
          grupoCtx.docId
        ),
        "inscripciones",
        String(
          inscripcionId
        )
      );

    /*
      Archivo lógico:
      NO borra el documento.
    */
    await updateDoc(
      inscripcionRef,
      {
        "privacidad.estado":
          "archivada",

        "privacidad.archivadaAt":
          serverTimestamp(),

        "privacidad.archivadaPor":
          nombreUsuario,

        "privacidad.archivadaPorCorreo":
          email,

        "privacidad.motivoArchivo":
          motivoLimpio,

        actualizadoAt:
          serverTimestamp(),

        actualizadoPor:
          nombreUsuario,

        actualizadoPorCorreo:
          email
      }
    );

    const cambios = [
      {
        campo:
          "privacidad.estado",

        anterior:
          estadoAnterior,

        nuevo:
          "archivada"
      }
    ];

    await registrarHistorialNominaPasajero(
      grupoCtx,
      item,
      {
        motivo:
          motivoLimpio,

        cambios,

        origen:
          "gestion_nomina",

        tipoMovimiento:
          "pasajero_archivado",

        titulo:
          "Pasajero archivado"
      }
    );

    cacheDetalle.delete(
      `${grupoCtx.docId}:${inscripcionId}`
    );

    await notificarCambio(
      grupoCtx,
      "pasajero_archivado",
      {
        inscripcionId:
          String(
            inscripcionId
          ),

        motivo:
          motivoLimpio
      }
    );

    return {
      ok:
        true
    };
  }


  function getAlertaInscripcionId(grupoCtx, inscripcionId) {
    return `${String(grupoCtx?.docId || grupoCtx?.groupId || "").trim()}_${String(inscripcionId || "").trim()}`;
  }

  async function guardarAlertaInscripcion(
    grupoCtx,
    inscripcion,
    {
      tipoAlerta = "",
      activa = true,
      resuelta = false
    } = {}
  ) {
    const inscripcionId = String(inscripcion?.id || "").trim();

    if (!inscripcionId) {
      return;
    }

    const alertaRef = doc(
      db,
      ALERTAS_INSCRIPCIONES_COLLECTION,
      getAlertaInscripcionId(grupoCtx, inscripcionId)
    );

    const payload = {
      activa: activa === true,
      resuelta: resuelta === true,

      tipoAlerta,
      tipoInscripcion: tipo(inscripcion),
      estadoCupo: texto(inscripcion?.estadoCupo),

      idGrupo: String(grupoCtx?.groupId || ""),
      groupDocId: String(grupoCtx?.docId || ""),
      inscripcionId,

      anoViaje: grupoCtx?.data?.anoViaje || "",
      colegio: texto(grupoCtx?.data?.colegio),
      curso: texto(grupoCtx?.data?.curso),
      aliasGrupo:
        texto(grupoCtx?.data?.aliasGrupo) ||
        texto(grupoCtx?.data?.nombreGrupo) ||
        texto(grupoCtx?.data?.colegio) ||
        String(grupoCtx?.groupId || ""),

      vendedora:
        texto(grupoCtx?.data?.vendedora) ||
        texto(grupoCtx?.data?.vendedoraCorreo),

      vendedoraCorreo:
        normalizarEmail(
          grupoCtx?.data?.vendedoraCorreo ||
          ""
        ),

      documento: documento(inscripcion),

      nombreParticipante:
        [nombres(inscripcion), apellidos(inscripcion)]
          .filter(Boolean)
          .join(" ")
          .trim(),

      nombreResponsable:
        texto(
          valor(
            inscripcion,
            [
              "contactoPrincipal.nombre",
              "contactoPrincipal.nombreCompleto",
              "responsable.nombre",
              "apoderado.nombre"
            ]
          )
        ),

      correoResponsable:
        normalizarEmail(
          valor(
            inscripcion,
            [
              "contactoPrincipal.correo",
              "responsable.correo",
              "apoderado.correo",
              "correo"
            ]
          )
        ),

      telefonoResponsable:
        texto(
          valor(
            inscripcion,
            [
              "contactoPrincipal.celular",
              "contactoPrincipal.telefono",
              "contactoPrincipal.whatsapp",
              "responsable.telefono",
              "apoderado.telefono",
              "telefono"
            ]
          )
        ),

      fechaFormulario:
        valor(
          inscripcion,
          [
            "meta.fechaInscripcion",
            "meta.fechaFormularioCliente",
            "fechaInscripcion",
            "fechaFormularioCliente",
            "creadoEn",
            "createdAt",
            "fechaCreacion",
            "fechaAprobacion"
          ]
        ) || null,

      actualizadoAt: serverTimestamp(),
      actualizadoPor: nombreUsuario,
      actualizadoPorCorreo: email
    };

    if (resuelta === true) {
      payload.resueltaAt = serverTimestamp();
      payload.resueltaPor = nombreUsuario;
      payload.resueltaPorCorreo = email;
    } else {
      payload.resueltaAt = deleteField();
      payload.resueltaPor = deleteField();
      payload.resueltaPorCorreo = deleteField();
    }

    await setDoc(
      alertaRef,
      payload,
      {
        merge: true
      }
    );
  }

  async function registrarHistorialOperacion(
    grupoCtx,
    {
      tipoMovimiento,
      titulo,
      mensaje,
      inscripcion,
      motivo = "",
      cambios = [],
      metadata = {}
    }
  ) {
    return registrarEventoNomina(
      grupoCtx,
      {
        inscripcion,
  
        tipoMovimiento,
  
        titulo,
  
        mensaje,
  
        motivo,
  
        cambios,
  
        origen:
          "gestion_nomina",
  
        metadata
      }
    );
  }
  async function esperarActualizacionResumen(
    grupoCtx,
    inscripcionId,
    {
      tipoEsperado = "",
      estadoCupoEsperado = "",
      intentos = 7,
      esperaMs = 450
    } = {}
  ) {
    const normalTipo =
      normalizar(
        tipoEsperado
      )
        .replace(
          /\s+/g,
          "_"
        );

    const normalEstado =
      normalizar(
        estadoCupoEsperado
      )
        .replace(
          /\s+/g,
          "_"
        );

    for (
      let intento = 0;
      intento < intentos;
      intento += 1
    ) {
      await new Promise(
        (resolve) =>
          window.setTimeout(
            resolve,
            esperaMs
          )
      );

      try {
        const snap =
          await getDoc(
            doc(
              db,
              "ventas_cotizaciones",
              String(grupoCtx.docId),
              "nomina_resumen",
              String(inscripcionId)
            )
          );

        if (!snap.exists()) {
          continue;
        }

        const data =
          snap.data() ||
          {};

        const tipoActual =
          normalizar(
            data.tipoInscripcion ||
            data.estadoInscripcion ||
            ""
          )
            .replace(
              /\s+/g,
              "_"
            );

        const estadoActual =
          normalizar(
            data.estadoCupo ||
            ""
          )
            .replace(
              /\s+/g,
              "_"
            );

        const coincideTipo =
          !normalTipo ||
          tipoActual ===
            normalTipo;

        const coincideEstado =
          !normalEstado ||
          estadoActual ===
            normalEstado;

        if (
          coincideTipo &&
          coincideEstado
        ) {
          return true;
        }
      } catch (error) {
        console.warn(
          "[inscripciones-manager] esperando nomina_resumen",
          error
        );
      }
    }

    return false;
  }

  async function marcarListaEsperaPagada(
    grupoCtx,
    inscripcionId
  ) {
    if (!puedeMarcarListaEsperaPagada()) {
      throw new Error(
        "Solo Administración, Supervisión o Admin pueden marcar la lista de espera como pagada."
      );
    }

    const item =
      await cargarInscripcionCompleta(
        grupoCtx,
        inscripcionId
      );

    if (!item) {
      throw new Error(
        "No se encontró la inscripción seleccionada."
      );
    }

    const tipoActual =
      normalizar(
        tipo(item)
      )
        .replace(
          /\s+/g,
          "_"
        );

    const estadoActual =
      normalizar(
        item.estadoCupo ||
        ""
      )
        .replace(
          /\s+/g,
          "_"
        );

    const esListaPendiente =
      tipoActual ===
        "lista_espera" &&
      ![
        "pagado",
        "confirmado"
      ].includes(
        estadoActual
      );

    if (!esListaPendiente) {
      throw new Error(
        "Esta inscripción ya no está como lista de espera pendiente."
      );
    }

    await updateDoc(
      doc(
        db,
        "ventas_cotizaciones",
        String(grupoCtx.docId),
        "inscripciones",
        String(inscripcionId)
      ),
      {
        tipoInscripcion:
          "lista_espera_pagada",

        estadoCupo:
          "pagado",

        listaEsperaPagada:
          true,

        listaEsperaPagadaPor:
          nombreUsuario,

        listaEsperaPagadaPorCorreo:
          email,

        listaEsperaPagadaAt:
          serverTimestamp(),

        actualizadoAt:
          serverTimestamp(),

        actualizadoPor:
          nombreUsuario,

        actualizadoPorCorreo:
          email
      }
    );

    const actualizado = {
      ...item,
      tipoInscripcion:
        "lista_espera_pagada",
      estadoCupo:
        "pagado",
      listaEsperaPagada:
        true
    };

    /*
      La alerta no desaparece:
      cambia desde "pendiente de pago" a
      "pagada pendiente de confirmar".
    */
    await guardarAlertaInscripcion(
      grupoCtx,
      actualizado,
      {
        tipoAlerta:
          "lista_espera_pagada_pendiente_confirmar",

        activa:
          true,

        resuelta:
          false
      }
    );

    await registrarHistorialOperacion(
      grupoCtx,
      {
        tipoMovimiento:
          "inscripcion_lista_espera_pagada",

        titulo:
          "Lista de espera pagada",

        mensaje:
          `${nombreUsuario} marcó como pagada la lista de espera de ${
            [
              nombres(item),
              apellidos(item)
            ]
              .filter(Boolean)
              .join(" ")
              .trim() ||
            "una persona"
          }.`,

        inscripcion:
          item
      }
    );

    cacheDetalle.delete(
      `${grupoCtx.docId}:${inscripcionId}`
    );

    await esperarActualizacionResumen(
      grupoCtx,
      inscripcionId,
      {
        tipoEsperado:
          "lista_espera_pagada",

        estadoCupoEsperado:
          "pagado"
      }
    );

    await notificarCambio(
      grupoCtx,
      "lista_espera_pagada",
      {
        inscripcionId:
          String(inscripcionId)
      }
    );

    return actualizado;
  }

  async function confirmarCupoListaEspera(
    grupoCtx,
    inscripcionId
  ) {
    if (!puedeConfirmarIngresoOCupo()) {
      throw new Error(
        "Solo Registro, Administración, Supervisión o Admin pueden confirmar el cupo."
      );
    }

    const item =
      await cargarInscripcionCompleta(
        grupoCtx,
        inscripcionId
      );

    if (!item) {
      throw new Error(
        "No se encontró la inscripción seleccionada."
      );
    }

    const estadoActual =
      normalizar(
        item.estadoCupo ||
        ""
      )
        .replace(
          /\s+/g,
          "_"
        );

    if (
      estadoActual !==
      "pagado"
    ) {
      throw new Error(
        "Antes de confirmar el cupo, la lista de espera debe estar marcada como pagada."
      );
    }

    await updateDoc(
      doc(
        db,
        "ventas_cotizaciones",
        String(grupoCtx.docId),
        "inscripciones",
        String(inscripcionId)
      ),
      {
        tipoInscripcion:
          "lista_espera_confirmada",

        estadoCupo:
          "confirmado",

        confirmadoDesdeListaEspera:
          true,

        confirmadoCupoPor:
          nombreUsuario,

        confirmadoCupoPorCorreo:
          email,

        confirmadoCupoAt:
          serverTimestamp(),

        actualizadoAt:
          serverTimestamp(),

        actualizadoPor:
          nombreUsuario,

        actualizadoPorCorreo:
          email
      }
    );

    const actualizado = {
      ...item,
      tipoInscripcion:
        "lista_espera_confirmada",
      estadoCupo:
        "confirmado",
      confirmadoDesdeListaEspera:
        true
    };

    await guardarAlertaInscripcion(
      grupoCtx,
      actualizado,
      {
        tipoAlerta:
          "",

        activa:
          false,

        resuelta:
          true
      }
    );

    await registrarHistorialOperacion(
      grupoCtx,
      {
        tipoMovimiento:
          "inscripcion_lista_espera_confirmada",

        titulo:
          "Cupo confirmado desde lista de espera pagada",

        mensaje:
          `${nombreUsuario} confirmó cupo para ${
            [
              nombres(item),
              apellidos(item)
            ]
              .filter(Boolean)
              .join(" ")
              .trim() ||
            "una persona"
          } desde lista de espera pagada.`,

        inscripcion:
          item
      }
    );

    cacheDetalle.delete(
      `${grupoCtx.docId}:${inscripcionId}`
    );

    await esperarActualizacionResumen(
      grupoCtx,
      inscripcionId,
      {
        tipoEsperado:
          "lista_espera_confirmada",

        estadoCupoEsperado:
          "confirmado"
      }
    );

    await notificarCambio(
      grupoCtx,
      "lista_espera_confirmada",
      {
        inscripcionId:
          String(inscripcionId)
      }
    );

    return actualizado;
  }

  async function confirmarNuevoIngreso(
    grupoCtx,
    inscripcionId
  ) {
    if (!puedeConfirmarIngresoOCupo()) {
      throw new Error(
        "Solo Registro, Administración, Supervisión o Admin pueden confirmar nuevos ingresos."
      );
    }

    const item =
      await cargarInscripcionCompleta(
        grupoCtx,
        inscripcionId
      );

    if (!item) {
      throw new Error(
        "No se encontró la inscripción seleccionada."
      );
    }

    const tipoActual =
      normalizar(
        tipo(item)
      )
        .replace(
          /\s+/g,
          "_"
        );

    const estadoActual =
      normalizar(
        item.estadoCupo ||
        ""
      )
        .replace(
          /\s+/g,
          "_"
        );

    if (
      tipoActual !==
        "nuevo_ingreso" ||
      estadoActual ===
        "confirmado"
    ) {
      throw new Error(
        "Esta inscripción ya no está como nuevo ingreso pendiente."
      );
    }

    await updateDoc(
      doc(
        db,
        "ventas_cotizaciones",
        String(grupoCtx.docId),
        "inscripciones",
        String(inscripcionId)
      ),
      {
        tipoInscripcion:
          "nuevo_ingreso_confirmado",

        estadoCupo:
          "confirmado",

        nuevoIngresoConfirmado:
          true,

        nuevoIngresoConfirmadoPor:
          nombreUsuario,

        nuevoIngresoConfirmadoPorCorreo:
          email,

        nuevoIngresoConfirmadoAt:
          serverTimestamp(),

        actualizadoAt:
          serverTimestamp(),

        actualizadoPor:
          nombreUsuario,

        actualizadoPorCorreo:
          email
      }
    );

    const actualizado = {
      ...item,
      tipoInscripcion:
        "nuevo_ingreso_confirmado",
      estadoCupo:
        "confirmado",
      nuevoIngresoConfirmado:
        true
    };

    await guardarAlertaInscripcion(
      grupoCtx,
      actualizado,
      {
        tipoAlerta:
          "",

        activa:
          false,

        resuelta:
          true
      }
    );

    await registrarHistorialOperacion(
      grupoCtx,
      {
        tipoMovimiento:
          "inscripcion_nuevo_ingreso_confirmado",

        titulo:
          "Nuevo ingreso confirmado",

        mensaje:
          `${nombreUsuario} confirmó como nuevo ingreso a ${
            [
              nombres(item),
              apellidos(item)
            ]
              .filter(Boolean)
              .join(" ")
              .trim() ||
            "una persona"
          }.`,

        inscripcion:
          item
      }
    );

    cacheDetalle.delete(
      `${grupoCtx.docId}:${inscripcionId}`
    );

    await esperarActualizacionResumen(
      grupoCtx,
      inscripcionId,
      {
        tipoEsperado:
          "nuevo_ingreso_confirmado",

        estadoCupoEsperado:
          "confirmado"
      }
    );

    await notificarCambio(
      grupoCtx,
      "nuevo_ingreso_confirmado",
      {
        inscripcionId:
          String(inscripcionId)
      }
    );

    return actualizado;
  }

  async function resetearCiclo(grupoCtx) {
    if (!esAdminOSupervision()) throw new Error("Solo Admin o Supervisión pueden resetear el ciclo.");
    await updateDoc(doc(db, "ventas_cotizaciones", grupoCtx.docId), {
      inscripcionHabilitada: false,
      inscripcionEstado: "cerrada",
      tokenInscripcion: deleteField(),
      linkInscripcion: deleteField(),
      inscripcion: deleteField(),
      inscripcionNuevos: deleteField(),
      inscripcionListaEspera: deleteField(),
      inscripcionLiberados: deleteField(),
      linkLiberadosActivo: false,
      tokenInscripcionLiberados: deleteField(),
      actualizadoAt: serverTimestamp(),
      actualizadoPor: nombreUsuario,
      actualizadoPorCorreo: email
    });
    await notificarCambio(grupoCtx, "ciclo_reseteado", {});
  }

  async function archivarNomina(grupoCtx, valor = true) {
    if (!puedeAdministrarNomina()) throw new Error("No tienes permisos para archivar la nómina.");
    await updateDoc(doc(db, "ventas_cotizaciones", grupoCtx.docId), {
      nominaArchivada: valor === true,
      nominaArchivadaAt: valor ? serverTimestamp() : deleteField(),
      nominaArchivadaPor: valor ? nombreUsuario : deleteField(),
      nominaArchivadaPorCorreo: valor ? email : deleteField(),
      actualizadoAt: serverTimestamp()
    });
    await notificarCambio(grupoCtx, "nomina_archivada", { valor: valor === true });
  }

  async function cargarHistorialNomina(
    grupoCtx
  ) {
    if (
      !grupoCtx?.docId
    ) {
      return [];
    }
  
    const snap =
      await getDocs(
        collection(
          db,
          "ventas_cotizaciones",
          String(
            grupoCtx.docId
          ),
          "historial_nomina"
        )
      );
  
    return snap.docs
      .map(
        (documentoSnap) => ({
          id:
            documentoSnap.id,
  
          ...(
            documentoSnap.data() ||
            {}
          )
        })
      )
      .sort(
        (a, b) =>
          getFechaHistorialMs(
            b.fecha
          ) -
          getFechaHistorialMs(
            a.fecha
          )
      );
  }
  
  
  async function agregarNotaHistorialNomina(
    grupoCtx,
    textoNota
  ) {
    if (
      !puedeAdministrarNomina()
    ) {
      throw new Error(
        "No tienes permisos para agregar notas a la nómina."
      );
    }
  
    const nota =
      texto(
        textoNota
      );
  
    if (!nota) {
      throw new Error(
        "Debes escribir una nota."
      );
    }
  
    await registrarEventoNomina(
      grupoCtx,
      {
        tipoMovimiento:
          "nota_nomina",
  
        titulo:
          "Nota administrativa",
  
        mensaje:
          nota,
  
        motivo:
          nota,
  
        origen:
          "gestion_nomina",
  
        registrarIndividual:
          false
      }
    );
  
    return {
      ok:
        true
    };
  }

  function getLinkNominaPublica(token = "") {
    return construirEnlaceNominaPublica(token);
  }
  
  function obtenerEstadoNominaPublica(grupoCtx = {}) {
    const data = grupoCtx?.data || {};
    const info = data.nominaPublica || {};
    const token = texto(info.token);
  
    return {
      activo: info.activo === true && !!token,
      token,
      link: getLinkNominaPublica(token)
    };
  }
  
  async function activarNominaPublica(grupoCtx = {}) {
    if (!puedeGestionarLinks(grupoCtx?.data || {})) {
      throw new Error(
        "No tienes permisos para administrar el link público de nómina."
      );
    }
  
    if (!grupoCtx?.docId) {
      throw new Error("No se pudo identificar el grupo.");
    }
  
    const anterior = obtenerEstadoNominaPublica(grupoCtx);
    const token = anterior.token || generarToken();
    const link = getLinkNominaPublica(token);
    const ahora = serverTimestamp();
  
    await setDoc(
      doc(db, "nominas_publicas", token),
      {
        token,
        activo: true,
        idGrupo: String(grupoCtx.groupId || grupoCtx.docId),
        groupDocId: String(grupoCtx.docId),
        colegio: texto(grupoCtx.data?.colegio),
        curso: texto(grupoCtx.data?.curso),
        anoViaje: grupoCtx.data?.anoViaje || "",
        destino:
          texto(grupoCtx.data?.destinoPrincipal) ||
          texto(grupoCtx.data?.destino),
        nombreGrupo:
          texto(grupoCtx.data?.aliasGrupo) ||
          texto(grupoCtx.data?.nombreGrupo) ||
          texto(grupoCtx.data?.colegio),
        tipo: "nomina_viva",
        actualizadoEn: ahora,
        actualizadoPor: nombreUsuario,
        actualizadoPorCorreo: email,
        ...(!anterior.token ? { creadoEn: ahora } : {})
      },
      { merge: true }
    );
  
    await setDoc(
      doc(db, "ventas_cotizaciones", String(grupoCtx.docId)),
      {
        nominaPublica: {
          activo: true,
          token,
          link,
          tipo: "nomina_viva",
          actualizadoEn: ahora,
          actualizadoPor: nombreUsuario,
          actualizadoPorCorreo: email
        }
      },
      { merge: true }
    );
  
    grupoCtx.data = {
      ...(grupoCtx.data || {}),
      nominaPublica: {
        activo: true,
        token,
        link,
        tipo: "nomina_viva"
      }
    };
  
    await notificarCambio(grupoCtx, "nomina_publica_activada", { token });
  
    return { activo: true, token, link };
  }
  
  async function desactivarNominaPublica(grupoCtx = {}) {
    if (!puedeGestionarLinks(grupoCtx?.data || {})) {
      throw new Error(
        "No tienes permisos para administrar el link público de nómina."
      );
    }
  
    const actual = obtenerEstadoNominaPublica(grupoCtx);
  
    if (!actual.token) {
      return { activo: false, token: "", link: "" };
    }
  
    const ahora = serverTimestamp();
  
    await setDoc(
      doc(db, "nominas_publicas", actual.token),
      {
        activo: false,
        actualizadoEn: ahora,
        actualizadoPor: nombreUsuario,
        actualizadoPorCorreo: email
      },
      { merge: true }
    );
  
    await setDoc(
      doc(db, "ventas_cotizaciones", String(grupoCtx.docId)),
      {
        "nominaPublica.activo": false,
        "nominaPublica.actualizadoEn": ahora,
        "nominaPublica.actualizadoPor": nombreUsuario,
        "nominaPublica.actualizadoPorCorreo": email
      },
      { merge: true }
    );
  
    grupoCtx.data = {
      ...(grupoCtx.data || {}),
      nominaPublica: {
        ...(grupoCtx.data?.nominaPublica || {}),
        activo: false
      }
    };
  
    await notificarCambio(grupoCtx, "nomina_publica_desactivada", {
      token: actual.token
    });
  
    return { ...actual, activo: false };
  }

  async function recargarGrupo(grupoCtx) {
    const snap = await getDoc(doc(db, "ventas_cotizaciones", grupoCtx.docId));
    if (!snap.exists()) return null;
    return mapGrupo(snap);
  }

  async function notificarCambio(
    grupoCtx,
    tipo,
    metadata
  ) {
    /*
      IMPORTANTE:
  
      Esta función YA NO escribe historial.
  
      El historial se registra mediante
      registrarEventoNomina().
  
      De esta forma evitamos crear dos registros
      por una misma acción.
    */
  
    if (
      typeof onChange ===
      "function"
    ) {
      await onChange({
        grupoCtx,
        tipo,
        metadata
      });
    }
  }

  return {
    resolverGrupo,
    recargarGrupo,
    detectarOrigenNomina,
    
    obtenerEstadoNominaPublica,
    activarNominaPublica,
    desactivarNominaPublica,

    cargarNomina,
    cargarInscripcionCompleta,
    
    cargarHistorialNomina,
    agregarNotaHistorialNomina,

    obtenerEstadoFases,
    abrirFase,
    cerrarFase,

    marcarCargadoPagos,
    actualizarPasajero,

    /*
      NUEVO EDITOR SEGURO
    */
    actualizarDatosNomina,
    archivarPasajero,

    marcarListaEsperaPagada,
    confirmarCupoListaEspera,
    confirmarNuevoIngreso,

    resetearCiclo,
    archivarNomina,

    puedeGestionarLinks,
    puedeAdministrarNomina,
    puedeMarcarListaEsperaPagada,
    puedeConfirmarIngresoOCupo,
    esAdminOSupervision
  };
}

/* =========================================================
   CUPOS RESERVADOS / VIAJEROS OPERATIVOS

   Un cupo reservado pendiente:
   - cuenta como VIAJA
   - NO es una persona individualizada
   - NO cuenta como ficha médica pendiente
   - NO cuenta como sin carnet

   Será creado/sincronizado por backend desde
   los registros SIN RUT de Sistema de Pagos.
========================================================= */

export function esCupoReservado(
  item = {}
) {
  const tipoRegistro =
    normalizar(
      item.tipoRegistro ||
      ""
    )
      .replace(
        /\s+/g,
        "_"
      );

  const tipoInscripcion =
    normalizar(
      item.tipoInscripcion ||
      item.estadoInscripcion ||
      ""
    )
      .replace(
        /\s+/g,
        "_"
      );

  return (
    item.esCupoReservado === true ||
    tipoRegistro ===
      "cupo_reservado" ||
    tipoInscripcion ===
      "cupo_reservado"
  );
}


export function esCupoReservadoPendiente(
  item = {}
) {
  if (
    !esCupoReservado(
      item
    )
  ) {
    return false;
  }

  const estado =
    normalizar(
      item.estadoCupoReservado ||
      item.cupoReservado?.estado ||
      item.estadoCupo ||
      ""
    )
      .replace(
        /\s+/g,
        "_"
      );

  return ![
    "consumido",
    "anulado",
    "eliminado",
    "cerrado"
  ].includes(
    estado
  );
}


function getTipoOperativoResumen(
  item = {}
) {
  const raw =
    item.tipoInscripcion ||
    item.estadoInscripcion ||
    item.faseInscripcion ||
    "";

  const tipo =
    normalizar(
      raw
    )
      .replace(
        /\s+/g,
        "_"
      );

  if (
    tipo ===
    "inscripcion_inicial"
  ) {
    return "nomina_inicial";
  }

  if (
    tipo ===
    "nomina_final_ficha_medica"
  ) {
    return "nomina_final";
  }

  if (
    tipo ===
    "sistema_de_pagos"
  ) {
    return "sistema_pagos";
  }

  if (
    tipo ===
    "cupo_liberado"
  ) {
    return "liberado";
  }

  return tipo;
}


export function esViajaOperativo(item = {}) {
  return esPersonaViajeraConteo(item);
}

export function resumirNomina(
  items = []
) {
  const lista =
    Array.isArray(
      items
    )
      ? items
      : [];

  const cuposReservados =
    lista.filter(
      esCupoReservadoPendiente
    );

  const personas =
    lista.filter(
      (item) =>
        !esCupoReservado(
          item
        )
    );

  const viajerosIdentificados =
    personas.filter(
      esViajaOperativo
    );

  const anulados =
    personas.filter(
      estaAnulada
    );

  /*
    Ficha médica y carnet solo tienen sentido
    para PERSONAS REALES que efectivamente viajan.
  */
  const fichaCompletaViajeros =
    viajerosIdentificados.filter(
      fichaCompleta
    );

  return {
    /*
      SIEMPRE EL NÚMERO PRINCIPAL.
    */
    viajan:
      viajerosIdentificados.length +
      cuposReservados.length,

    viajanIdentificados:
      viajerosIdentificados.length,

    cuposReservados:
      cuposReservados.length,

    anulados:
      anulados.length,

    /*
      Total físico de documentos visibles.
      Incluye cupos reservados.
    */
    total:
      lista.length,

    /*
      Total de personas reales.
      No incluye placeholders de cupo.
    */
    personas:
      personas.length,

    fichaCompleta:
      fichaCompletaViajeros.length,

    fichaPendiente:
      viajerosIdentificados.length -
      fichaCompletaViajeros.length,

    conCarnet:
      viajerosIdentificados.filter(
        tieneCarnet
      ).length,

    sinCarnet:
      viajerosIdentificados.filter(
        (item) =>
          !tieneCarnet(
            item
          )
      ).length
  };
}

export function exportarNominaCsv(items = [], nombre = "nomina.csv") {
  const columnas = ["RUT", "NOMBRE", "APELLIDO", "TIPO", "ESTADO", "FICHA COMPLETA", "ANULADO", "CORREO", "TELEFONO", "CARNET"];
  const filas = items.map(i => [
    documento(i), nombres(i), apellidos(i), tipo(i), estado(i), fichaCompleta(i) ? "SI" : "NO",
    estaAnulada(i) ? "SI" : "NO", correo(i), telefono(i), tieneCarnet(i) ? "SI" : "NO"
  ]);
  const csv = [columnas, ...filas].map(f => f.map(v => `"${String(v ?? "").replaceAll('"', '""')}"`).join(";")).join("\n");
  const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = nombre; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const camposPasajero = {
  documento,
  nombres,
  apellidos,
  tipo,
  estado,
  correo,
  telefono,
  fichaCompleta,
  tieneCarnet,
  estaAnulada,

  esCupoReservado,
  esCupoReservadoPendiente,
  esViajaOperativo
};

function mapGrupo(snap) { return { docId: snap.id, groupId: String(snap.data()?.idGrupo || snap.id), data: snap.data() || {} }; }
function estadoSecundario(data = {}, clave, label) { return { clave, label, activo: data?.activo === true, token: texto(data?.tokenActual) }; }
function campoFase(clave) { if (clave === "nuevo_ingreso") return "inscripcionNuevos"; if (clave === "lista_espera") return "inscripcionListaEspera"; if (clave === "liberados") return "inscripcionLiberados"; throw new Error("Fase inválida."); }
function generarToken() { const bytes = new Uint8Array(24); crypto.getRandomValues(bytes); return [...bytes].map(b => b.toString(16).padStart(2, "0")).join(""); }
function noEliminada(i) { const e = normalizar(i?.privacidad?.estado); return e !== "eliminada_logica" && e !== "archivada"; }
function ordenarNomina(items) { return [...items].sort((a,b) => Number(estaAnulada(a))-Number(estaAnulada(b)) || nombres(a).localeCompare(nombres(b), "es")); }
function valor(i, paths) { for (const p of paths) { const v = p.split(".").reduce((o,k)=>o?.[k], i); if (v !== undefined && v !== null && String(v).trim() !== "") return v; } return ""; }
function documento(i) {
  return texto(
    valor(
      i,
      [
        "identificacion.documento",
        "identificacion.rutCompleto",
        "identificacion.documentoNormalizado",
        "rut",
        "documento",
        "pasajero.rut",
        "datosPersonales.rut",
        "participante.rut"
      ]
    ) || i?.id
  );
}

function nombres(i) {
  return texto(
    valor(
      i,
      [
        "identificacion.nombres",
        "identificacion.nombre",
        "nombre",
        "nombres",
        "pasajero.nombre",
        "pasajero.nombres",
        "datosPersonales.nombre",
        "datosPersonales.nombres",
        "participante.nombre",
        "participante.nombres"
      ]
    )
  );
}

function apellidos(i) {
  const directo =
    texto(
      valor(
        i,
        [
          "identificacion.apellidos",
          "apellido",
          "apellidos",
          "pasajero.apellido",
          "pasajero.apellidos",
          "datosPersonales.apellido",
          "datosPersonales.apellidos",
          "participante.apellido",
          "participante.apellidos"
        ]
      )
    );

  if (directo) {
    return directo;
  }

  const primerApellido =
    texto(
      valor(
        i,
        [
          "identificacion.primerApellido",
          "primerApellido",
          "pasajero.primerApellido",
          "datosPersonales.primerApellido",
          "participante.primerApellido"
        ]
      )
    );

  const segundoApellido =
    texto(
      valor(
        i,
        [
          "identificacion.segundoApellido",
          "segundoApellido",
          "pasajero.segundoApellido",
          "datosPersonales.segundoApellido",
          "participante.segundoApellido"
        ]
      )
    );

  return [
    primerApellido,
    segundoApellido
  ]
    .filter(Boolean)
    .join(" ");
}
function tipo(i) { return texto(valor(i,["tipoInscripcion","tipo","pasajero.tipo"])); }
function estado(i) { return texto(valor(i,["estado","estadoInscripcion","estadoCupo","pasajero.estado"])); }
function correo(i) { return texto(valor(i,["correo","contactoPrincipal.correo","pasajero.correo","datosContacto.correo"])); }
function telefono(i) { return texto(valor(i,["telefono","contactoPrincipal.telefono","contactoPrincipal.celular","pasajero.telefono"])); }
export function fichaCompleta(item = {}) {
  return fichaCompletaConteoNomina(item);
}
function tieneCarnet(item = {}) {
  return carnetCompletoConteoNomina(item);
}
function estaAnulada(item = {}) {
  return estaExcluidoConteoNomina(item);
}
function texto(v) { return String(v ?? "").trim(); }
function normalizar(v) { return texto(v).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(); }
function normalizarEmail(v) { return normalizar(v).replace(/\s+/g, ""); }

/* =========================================================
   CRITERIO COMÚN: PERSONAS QUE VIAJAN
========================================================= */

function claveConteoNomina(value = "") {
  return String(value ?? "")
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, "_");
}

export function tipoConteoNomina(item = {}) {
  const key = claveConteoNomina(
    item.tipoInscripcion ||
    item.estadoInscripcion ||
    item.faseInscripcion ||
    item.tipo ||
    item.pasajero?.tipo ||
    "nomina_inicial"
  );

  const equivalencias = {
    inscripcion_inicial: "nomina_inicial",
    normal: "nomina_inicial",
    nomina_final_ficha_medica: "nomina_final",
    sistema_de_pagos: "sistema_pagos",
    nuevos: "nuevo_ingreso",
    nuevo_inscrito: "nuevo_ingreso",
    lista_de_espera: "lista_espera",
    cupo_liberado: "liberado",
    liberados: "liberado",
    ingreso_liberado: "liberado",
    liberado_confirmado: "liberado"
  };

  return equivalencias[key] || key;
}

function esReservaConteoNomina(item = {}) {
  return (
    item.esCupoReservado === true ||
    claveConteoNomina(item.tipoRegistro) === "cupo_reservado" ||
    tipoConteoNomina(item) === "cupo_reservado"
  );
}

export function estaExcluidoConteoNomina(item = {}) {
  const privacidad = claveConteoNomina(
    item.privacidad?.estado ||
    item.estadoPrivacidad
  );

  /*
    El archivo o eliminación siempre se respeta.
  */
  if (
    item.archivada === true ||
    [
      "archivada",
      "eliminada",
      "eliminada_logica"
    ].includes(privacidad)
  ) {
    return true;
  }

  /*
    Las anulaciones explícitas siguen teniendo prioridad.
    No confundimos estas marcas con el "no viaja"
    heredado desde Sistema de Pagos.
  */
  if (
    item.anulado === true ||
    item.anulada === true
  ) {
    return true;
  }

  const estadosPropios = [
    item.estado,
    item.estadoViaje,
    item.estadoCupo
  ].map(claveConteoNomina);

  if (
    estadosPropios.some((estado) =>
      estado.includes("anulad")
    )
  ) {
    return true;
  }

  /*
    La lista de espera vigente prevalece sobre
    las marcas de "no viaja" de Sistema de Pagos.

    Esto NO confirma el cupo:
    esPersonaViajeraConteo() sigue determinando
    si la persona cuenta como viajero confirmado.
  */
  const tipoActual = tipoConteoNomina(item);

  const esListaEspera = [
    "lista_espera",
    "lista_espera_pagada",
    "lista_espera_confirmada"
  ].includes(tipoActual);

  if (esListaEspera) {
    return false;
  }

  /*
    Para los demás tipos conservamos el criterio anterior.
  */
  if (item.noViaja === true) {
    return true;
  }

  const estados = [
    ...estadosPropios,
    claveConteoNomina(item.sistemaPagos?.estado),
    claveConteoNomina(item.sistemaPagos?.estadoViaje)
  ];

  if (
    estados.some((estado) =>
      estado.includes("anulad") ||
      [
        "no_viaja",
        "eliminado_en_sp",
        "eliminada_en_sp"
      ].includes(estado)
    )
  ) {
    return true;
  }

  return [
    item.viaja,
    item.sistemaPagos?.viaja
  ].some((value) =>
    value !== undefined &&
    value !== null &&
    value !== "" &&
    ["false", "no", "0", "no_viaja"].includes(
      claveConteoNomina(value)
    )
  );
}

export function esPersonaViajeraConteo(item = {}) {
  if (
    estaExcluidoConteoNomina(item) ||
    esReservaConteoNomina(item)
  ) {
    return false;
  }

  const tipo = tipoConteoNomina(item);

  const estadoCupo = claveConteoNomina(
    item.estadoCupo ||
    item.cupo?.estado ||
    item.estado ||
    ""
  );

  if (
    tipo === "lista_espera" ||
    tipo === "lista_espera_pagada"
  ) {
    return estadoCupo === "confirmado";
  }

  if (tipo === "nuevo_ingreso") {
    return estadoCupo === "confirmado";
  }

  if (tipo === "liberado") {
    // Los liberados registrados viajan.
    // Una marca explícita pendiente impide contarlos.
    return ![
      "pendiente",
      "por_confirmar",
      "rechazado"
    ].includes(estadoCupo);
  }

  return [
    "nomina_inicial",
    "nomina_inicial_confirmada",
    "nomina_final",
    "sistema_pagos",
    "nuevo_ingreso_confirmado",
    "lista_espera_confirmada"
  ].includes(tipo);
}

export function esReservaPendienteConteo(item = {}) {
  if (
    !esReservaConteoNomina(item) ||
    estaExcluidoConteoNomina(item)
  ) {
    return false;
  }

  const estado = claveConteoNomina(
    item.estadoCupoReservado ||
    item.cupoReservado?.estado ||
    item.estadoCupo ||
    ""
  );

  return ![
    "consumido",
    "anulado",
    "eliminado",
    "cerrado"
  ].includes(estado);
}

function fichaCompletaConteoNomina(item = {}) {
  if (esReservaConteoNomina(item)) {
    return false;
  }

  const tipo = tipoConteoNomina(item);

  // Misma regla que ya utiliza inscripciones-manager.js:
  // estos formularios exigen ficha médica al guardarse.
  if (
    [
      "nomina_inicial",
      "nomina_inicial_confirmada",
      "nomina_final",
      "nuevo_ingreso",
      "nuevo_ingreso_confirmado",
      "lista_espera",
      "lista_espera_pagada",
      "lista_espera_confirmada",
      "liberado"
    ].includes(tipo)
  ) {
    return true;
  }

  const marcas = [
    item.fichaCompleta,
    item.fichaMedicaCompleta,
    item.nominaFinalCompleta,
    item.fichaMedicaCompletada,
    item.nominaFinalCompletada,
    item.fichaMedica?.completa
  ];

  if (marcas.some((value) => value === true)) {
    return true;
  }

  return [
    item.fichaMedicaEstado,
    item.estadoFichaMedica,
    item.fichaMedica?.estado
  ].some((value) =>
    [
      "completa",
      "completada",
      "completo",
      "ok",
      "confirmada"
    ].includes(claveConteoNomina(value))
  );
}

function carnetCompletoConteoNomina(item = {}) {
  const esSi = (value) =>
    value === true ||
    ["true", "si", "1"].includes(
      claveConteoNomina(value)
    );

  const marcas = [
    item.tieneCarnet,
    item.tieneCarnetIdentidad,
    item.carnet?.tieneCarnetIdentidad,
    item.tieneCredencialSistemaPagos,
    item.sistemaPagos?.tieneCarnet,
    item.sistemaPagos?.tieneCredencial,
    item.sistemaPagos?.tiene_credencial,
    item.pagos?.tieneCredencial,
    item.pagos?.tiene_credencial,
    item.tieneCredencial,
    item.tiene_credencial,
    item.credencial?.tiene,
    item.documentos?.carnetIdentidad
  ];

  if (marcas.some(esSi)) {
    return true;
  }

  const existeArchivo = (archivo) => {
    if (typeof archivo === "string") {
      return archivo.trim().length > 0;
    }

    if (!archivo || typeof archivo !== "object") {
      return false;
    }

    return [
      archivo.ruta,
      archivo.path,
      archivo.url,
      archivo.downloadURL,
      archivo.nombreOriginal
    ].some((value) =>
      typeof value === "string" &&
      value.trim().length > 0
    );
  };

  const tieneLado = (lado) =>
    [
      item.archivosEspeciales?.[lado],
      item.archivos?.[lado],
      item.documentos?.[lado]
    ].some(existeArchivo);

  return (
    tieneLado("carnetFrente") &&
    tieneLado("carnetReverso")
  );
}
