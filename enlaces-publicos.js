const ORIGEN_PUBLICO = "https://ventas-rt.vercel.app";

const FASES_PUBLICAS = {
  inscripcion_inicial: "normal",
  normal: "normal",
  nomina_final: "nomina_final",
  nuevo_ingreso: "nuevos",
  nuevos: "nuevos",
  lista_espera: "lista_espera",
  liberados: "liberado",
  liberado: "liberado"
};

export function construirEnlaceInscripcion(docId, fase, token) {
  const grupo = String(docId ?? "").trim();
  const tokenVigente = String(token ?? "").trim();
  const fasePublica = FASES_PUBLICAS[String(fase ?? "").trim().toLowerCase()];

  if (!grupo || !fasePublica || !tokenVigente) return "";

  const url = new URL("/inscripcion.html", ORIGEN_PUBLICO);
  url.searchParams.set("grupo", grupo);
  url.searchParams.set("fase", fasePublica);
  url.searchParams.set("token", tokenVigente);
  return url.href;
}

export function construirEnlaceNominaPublica(token) {
  const tokenVigente = String(token ?? "").trim();
  if (!tokenVigente) return "";

  const url = new URL("/nomina.html", ORIGEN_PUBLICO);
  url.searchParams.set("t", tokenVigente);
  return url.href;
}
