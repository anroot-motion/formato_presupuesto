/* =============================================================================
   Generador de Propuestas — Worker de Cloudflare (app + API)
   -----------------------------------------------------------------------------
   Reconstruido el 2026-12-15 a partir del bundle desplegado en Cloudflare
   (worker.js descargado del panel). Mismo comportamiento que producción.

   Acceso: credenciales de Axis (binding de servicio AXIS) + Turnstile. Aquí solo
   se decide QUIÉN puede usar el generador (tabla usuarios y ADMIN_EMAILS).
   Datos: D1 (índice, usuarios y bloqueos) + R2 (contenido de cada documento).

   Bindings / variables (wrangler.jsonc):
     DB, DOCS          D1 y R2
     ASSETS            carpeta ../app
     AXIS              servicio de Axis; AXIS_BASE_URL = su URL base
     ADMIN_EMAILS      correos administradores, separados por coma
     LIMIT_LOGIN       (opcional) rate limiter del login
     SECRETO_SESION    secreto: npx wrangler secret put SECRETO_SESION
   ========================================================================== */
import { crearDriver } from "./db-d1.mjs";

const JSONH = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff"
};
const enc = new TextEncoder();
const j = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { ...JSONH, ...extra } });
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uTexto = (s) => b64u(enc.encode(s));
const deB64u = (s) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return atob(s);
};
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function hmac(secreto, texto) {
  const llave = await crypto.subtle.importKey("raw", enc.encode(secreto), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", llave, enc.encode(texto)));
}
function igualesSeguro(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function emitirToken(env, usuario) {
  const cuerpo = b64uTexto(JSON.stringify({
    correo: usuario.correo,
    nombre: usuario.nombre,
    exp: Date.now() + 12 * 60 * 60 * 1e3
  }));
  return cuerpo + "." + await hmac(env.SECRETO_SESION, cuerpo);
}
async function validarToken(env, req) {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const punto = token.lastIndexOf(".");
  if (punto < 0) return null;
  const cuerpo = token.slice(0, punto), firma = token.slice(punto + 1);
  if (!igualesSeguro(await hmac(env.SECRETO_SESION, cuerpo), firma)) return null;
  try {
    const datos = JSON.parse(deB64u(cuerpo));
    if (!datos.exp || datos.exp < Date.now()) return null;
    return datos;
  } catch {
    return null;
  }
}
const esAdmin = (env, correo) => (env.ADMIN_EMAILS || "admin@motioncorp.com.mx").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean).includes(correo);
async function autorizado(env, db, correo) {
  if (esAdmin(env, correo)) return true;
  const u = await db.usuarioPorCorreo(correo);
  return !!(u && u.activo);
}
async function manejar(req, env, db) {
  const url = new URL(req.url);
  const ruta = url.pathname.replace(/\/+$/, "");
  const metodo = req.method.toUpperCase();
  try {
    if (ruta === "/api/salud") return j({ ok: true, servicio: "propuesta", version: 2 });
    if (ruta === "/api/login" && metodo === "POST") {
      if (env.LIMIT_LOGIN) {
        const { success } = await env.LIMIT_LOGIN.limit({ key: req.headers.get("cf-connecting-ip") || "sin-ip" });
        if (!success) return j({ error: "Demasiados intentos. Intenta de nuevo en un minuto." }, 429);
      }
      const { correo, contrasena, turnstileToken } = await req.json();
      if (!correo || !contrasena) return j({ error: "Correo y contraseña son obligatorios." }, 400);
      if (!turnstileToken) return j({ error: "Verificación de seguridad requerida." }, 400);
      if (!env.AXIS || !env.SECRETO_SESION) return j({ error: "Falta configurar AXIS o SECRETO_SESION en el Worker." }, 500);
      const r = await env.AXIS.fetch(`${env.AXIS_BASE_URL}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: correo.trim(), password: contrasena, force: true, turnstileToken, app: "propuesta" })
      });
      if (!r.ok) {
        const cuerpo = await r.json().catch(() => ({}));
        return j({ error: cuerpo.error || "Credenciales inválidas." }, r.status === 403 || r.status === 429 ? r.status : 401);
      }
      const { usuario } = await r.json();
      const u = {
        correo: String(usuario?.email || correo).trim().toLowerCase(),
        nombre: [usuario?.nombre, usuario?.apellido].filter(Boolean).join(" ") || correo
      };
      if (!await autorizado(env, db, u.correo))
        return j({ error: "Tu cuenta de Axis no tiene acceso a esta herramienta. Pide acceso al administrador." }, 403);
      return j({ token: await emitirToken(env, u), correo: u.correo, nombre: u.nombre, admin: esAdmin(env, u.correo) });
    }
    const sesion = await validarToken(env, req);
    if (!sesion) return j({ error: "Sesión inválida o vencida." }, 401);
    if (!await autorizado(env, db, sesion.correo)) return j({ error: "Sesión inválida o vencida." }, 401);
    const admin = esAdmin(env, sesion.correo);
    if (ruta === "/api/usuarios" || ruta.startsWith("/api/usuarios/")) {
      if (!admin) return j({ error: "Solo el administrador." }, 403);
      if (ruta === "/api/usuarios" && metodo === "GET") return j({ usuarios: await db.listarUsuarios() });
      if (ruta === "/api/usuarios" && metodo === "POST") {
        const { correo, nombre } = await req.json();
        const c = String(correo || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c)) return j({ error: "Correo no válido." }, 400);
        if (esAdmin(env, c) || await db.usuarioPorCorreo(c)) return j({ error: "Ese correo ya tiene acceso." }, 409);
        await db.crearUsuario({ correo: c, nombre: String(nombre || "").trim() || c, autor: sesion.correo });
        return j({ ok: true });
      }
      const mU = ruta.match(/^\/api\/usuarios\/([^/]+)$/);
      if (mU) {
        const c = decodeURIComponent(mU[1]).toLowerCase();
        if (metodo === "PATCH") {
          const { activo } = await req.json();
          if (typeof activo !== "boolean") return j({ error: "Falta el campo activo." }, 400);
          if (!await db.cambiarActivo(c, activo)) return j({ error: "Usuario no encontrado." }, 404);
          return j({ ok: true });
        }
        if (metodo === "DELETE") {
          if (!await db.eliminarUsuario(c)) return j({ error: "Usuario no encontrado." }, 404);
          return j({ ok: true });
        }
      }
      return j({ error: "Ruta no encontrada." }, 404);
    }
    if (ruta === "/api/documentos" && metodo === "GET")
      return j({ documentos: await db.listarDocumentos() });
    if (ruta === "/api/documentos" && metodo === "POST") {
      const { nombre, estado } = await req.json();
      const limpio = (nombre || "").trim();
      if (!limpio) return j({ error: "El documento necesita nombre." }, 400);
      if (await db.documentoPorNombre(limpio)) return j({ error: "Ya existe un documento con ese nombre." }, 409);
      const doc = await db.crearDocumento({ nombre: limpio, estado: estado || {}, autor: sesion.correo });
      return j({ ok: true, id: doc.id, version: doc.version });
    }
    const mLock = ruta.match(/^\/api\/documentos\/([^/]+)\/(bloquear|desbloquear)$/);
    if (mLock && metodo === "POST") {
      const id = decodeURIComponent(mLock[1]);
      const actual = await db.bloqueoDe(id);
      if (actual === void 0) return j({ error: "Documento no encontrado." }, 404);
      if (mLock[2] === "bloquear") {
        const b = await db.bloquear(id, sesion.correo, sesion.nombre);
        if (b) return j({ ok: true, bloqueo: b });
        const vig = await db.bloqueoDe(id);
        return j({ error: "locked", ...vig || {} }, 423);
      }
      const { forzar } = await req.json().catch(() => ({}));
      if (forzar) {
        if (!admin) return j({ error: "Solo el administrador puede quitar el bloqueo de otra persona." }, 403);
        await db.desbloquear(id, null);
      } else await db.desbloquear(id, sesion.correo);
      return j({ ok: true });
    }
    const mDoc = ruta.match(/^\/api\/documentos\/([^/]+)(\/duplicar)?$/);
    if (mDoc) {
      const id = decodeURIComponent(mDoc[1]);
      const doc = await db.documentoPorId(id);
      if (!doc) return j({ error: "Documento no encontrado." }, 404);
      if (mDoc[2] && metodo === "POST") {
        const { nombre } = await req.json().catch(() => ({}));
        let nuevo = (nombre || "").trim() || doc.nombre + " (copia)";
        let i = 2;
        while (await db.documentoPorNombre(nuevo)) nuevo = doc.nombre + " (copia " + i++ + ")";
        const copia = await db.crearDocumento({ nombre: nuevo, estado: doc.estado, autor: sesion.correo });
        return j({ ok: true, id: copia.id, nombre: nuevo });
      }
      if (metodo === "GET") return j({ documento: doc });
      if ((metodo === "PUT" || metodo === "DELETE") && doc.bloqueo && doc.bloqueo.correo !== sesion.correo)
        return j({ error: doc.bloqueo.nombre + " tiene bloqueado este documento. Espera a que lo libere.", nombre: doc.bloqueo.nombre, correo: doc.bloqueo.correo }, 423);
      if (metodo === "PUT") {
        const { nombre, estado, version, forzar } = await req.json();
        if (!forzar && version !== void 0 && version !== doc.version)
          return j({ error: "conflicto", version: doc.version, actualizado: doc.actualizado, autor: doc.autor }, 409);
        if (nombre !== void 0) {
          const limpio = (nombre || "").trim();
          if (!limpio) return j({ error: "El documento necesita nombre." }, 400);
          const otro = await db.documentoPorNombre(limpio);
          if (otro && otro.id !== doc.id) return j({ error: "Ya existe un documento con ese nombre." }, 409);
        }
        const cambios = {
          ...nombre !== void 0 ? { nombre: nombre.trim() } : {},
          ...estado !== void 0 ? { estado } : {},
          autor: sesion.correo
        };
        const esperada = !forzar && version !== void 0 ? version : void 0;
        let act = await db.actualizarDocumento(id, cambios, esperada);
        for (let intento = 0; !act && forzar && intento < 3; intento++)
          act = await db.actualizarDocumento(id, cambios, void 0);
        if (!act) {
          const vig = await db.documentoPorId(id);
          if (!vig) return j({ error: "Documento no encontrado." }, 404);
          return j({ error: "conflicto", version: vig.version, actualizado: vig.actualizado, autor: vig.autor }, 409);
        }
        await db.bloquear(id, sesion.correo, sesion.nombre);
        return j({ ok: true, version: act.version });
      }
      if (metodo === "DELETE") {
        await db.eliminarDocumento(id);
        return j({ ok: true });
      }
    }
    return j({ error: "Ruta no encontrada." }, 404);
  } catch (e) {
    return j({ error: "Error interno: " + (e && e.message || e) }, 500);
  }
}

export default {
  async fetch(req, env, ctx) {
    if (new URL(req.url).pathname.startsWith("/api/")) return manejar(req, env, crearDriver(env));
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response("Generador de Propuestas — API activa. La app se sirve como asset estático.", { status: 200 });
  }
};
export { manejar };
