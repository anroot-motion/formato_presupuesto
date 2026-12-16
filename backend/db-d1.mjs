/* Driver Cloudflare — D1 (SQLite) para usuarios autorizados, índice de documentos
   y bloqueos de edición; R2 para el contenido completo de cada documento.
   Bindings (wrangler.jsonc):  DB = base D1  ·  DOCS = bucket R2
   Tablas: ver sql/esquema-d1.sql.
   Reconstruido el 2026-12-15 a partir del bundle desplegado en Cloudflare.

   Cada versión se escribe en R2 con llave propia (docs/<id>/v<N>-<azar>.json) y D1 apunta
   a la vigente; las anteriores se conservan 30 días. La actualización es condicional a la
   versión esperada (si dos personas guardan a la vez, solo una gana). El bloqueo de edición
   dura 15 minutos y se renueva mientras la pestaña siga abierta. */

export function crearDriver(env) {
  const DB = env.DB, R2 = env.DOCS;
  if (!DB || !R2) throw new Error("Faltan los bindings DB (D1) y/o DOCS (R2) en wrangler.jsonc.");
  const ahora = () => (new Date()).toISOString();
  const llave = (id, v) => `docs/${id}/v${v}-${crypto.randomUUID().slice(0, 8)}.json`;
  const COLS = "id, nombre, autor, version, bytes, creado, actualizado";
  const COLS_LISTA = COLS + ", bloqueado_por, bloqueado_nombre, bloqueado_hasta";
  const BLOQUEO_MS = 15 * 60 * 1e3;
  function conBloqueo(f) {
    const { bloqueado_por, bloqueado_nombre, bloqueado_hasta, ...resto } = f;
    const vigente = bloqueado_por && bloqueado_hasta && bloqueado_hasta > ahora();
    return { ...resto, bloqueo: vigente ? { correo: bloqueado_por, nombre: bloqueado_nombre || bloqueado_por, hasta: bloqueado_hasta } : null };
  }
  const RETENCION_MS = 30 * 24 * 60 * 60 * 1e3;
  async function leerEstado(fila) {
    const obj = await R2.get(fila.objeto);
    if (!obj) throw new Error("El contenido de este documento no está en R2 (" + fila.objeto + ").");
    return JSON.parse(await obj.text());
  }
  async function listarVersiones(id) {
    const todos = [];
    let cursor;
    do {
      const r = await R2.list({ prefix: `docs/${id}/`, cursor });
      todos.push(...r.objects);
      cursor = r.truncated ? r.cursor : void 0;
    } while (cursor);
    return todos;
  }
  async function purgar(id, vigente) {
    const limite = Date.now() - RETENCION_MS;
    const viejas = (await listarVersiones(id)).filter((o) => o.key !== vigente && new Date(o.uploaded).getTime() < limite).map((o) => o.key);
    if (viejas.length) await R2.delete(viejas);
  }
  async function escribirEstado(id, v, estado) {
    const texto = JSON.stringify(estado || {});
    const k = llave(id, v);
    await R2.put(k, texto, { httpMetadata: { contentType: "application/json" } });
    return { objeto: k, bytes: texto.length };
  }
  return {
    /* ---------- usuarios autorizados (las contraseñas viven en Axis) ---------- */
    async usuarioPorCorreo(correo) {
      const u = await DB.prepare("SELECT correo, nombre, activo FROM usuarios WHERE correo = ?").bind(correo).first();
      return u ? { ...u, activo: !!u.activo } : null;
    },
    async listarUsuarios() {
      const { results } = await DB.prepare("SELECT correo, nombre, activo, creado, creado_por FROM usuarios ORDER BY correo").all();
      return results.map((u) => ({ ...u, activo: !!u.activo }));
    },
    async crearUsuario({ correo, nombre, autor }) {
      await DB.prepare("INSERT INTO usuarios (correo, nombre, activo, creado, creado_por) VALUES (?, ?, 1, ?, ?)").bind(correo, nombre, ahora(), autor).run();
    },
    async cambiarActivo(correo, activo) {
      const r = await DB.prepare("UPDATE usuarios SET activo = ? WHERE correo = ?").bind(activo ? 1 : 0, correo).run();
      return r.meta.changes === 1;
    },
    async eliminarUsuario(correo) {
      const r = await DB.prepare("DELETE FROM usuarios WHERE correo = ?").bind(correo).run();
      return r.meta.changes === 1;
    },
    /* ---------- documentos ---------- */
    async listarDocumentos() {
      const { results } = await DB.prepare(`SELECT ${COLS_LISTA} FROM documentos ORDER BY actualizado DESC`).all();
      return results.map(conBloqueo);
    },
    async documentoPorId(id) {
      const f = await DB.prepare("SELECT * FROM documentos WHERE id = ?").bind(id).first();
      if (!f) return null;
      const { objeto, ...resto } = conBloqueo(f);
      return { ...resto, estado: await leerEstado(f) };
    },
    /* bloqueo vigente de un documento; undefined si el documento no existe (consulta ligera, sin R2) */
    async bloqueoDe(id) {
      const f = await DB.prepare("SELECT bloqueado_por, bloqueado_nombre, bloqueado_hasta FROM documentos WHERE id = ?").bind(id).first();
      return f ? conBloqueo(f).bloqueo : void 0;
    },
    /* toma o renueva el bloqueo: solo procede si está libre, caducado o ya es de esa persona */
    async bloquear(id, correo, nombre) {
      const hasta = new Date(Date.now() + BLOQUEO_MS).toISOString();
      const r = await DB.prepare("UPDATE documentos SET bloqueado_por = ?, bloqueado_nombre = ?, bloqueado_hasta = ? WHERE id = ? AND (bloqueado_por IS NULL OR bloqueado_por = ? OR bloqueado_hasta < ?)").bind(correo, nombre, hasta, id, correo, ahora()).run();
      return r.meta.changes === 1 ? { correo, nombre, hasta } : null;
    },
    /* correo = null libera sin importar de quién sea (solo administrador) */
    async desbloquear(id, correo) {
      const sql = "UPDATE documentos SET bloqueado_por = NULL, bloqueado_nombre = NULL, bloqueado_hasta = NULL WHERE id = ?" + (correo ? " AND bloqueado_por = ?" : "");
      await DB.prepare(sql).bind(...correo ? [id, correo] : [id]).run();
    },
    async documentoPorNombre(nombre) {
      return await DB.prepare("SELECT id, nombre FROM documentos WHERE nombre = ?").bind(nombre).first();
    },
    async crearDocumento({ nombre, estado, autor }) {
      const id = crypto.randomUUID(), t = ahora();
      const { objeto, bytes } = await escribirEstado(id, 1, estado);
      try {
        await DB.prepare("INSERT INTO documentos (id, nombre, autor, version, objeto, bytes, creado, actualizado) VALUES (?, ?, ?, 1, ?, ?, ?, ?)").bind(id, nombre, autor, objeto, bytes, t, t).run();
      } catch (e) {
        await R2.delete(objeto);
        throw e;
      }
      return { id, nombre, autor, version: 1, actualizado: t };
    },
    /* versionEsperada: si viene, la actualización solo procede si D1 sigue en esa
       versión; devuelve null cuando alguien más guardó antes (conflicto). */
    async actualizarDocumento(id, cambios, versionEsperada) {
      const actual = await DB.prepare("SELECT version, objeto FROM documentos WHERE id = ?").bind(id).first();
      if (!actual) return null;
      if (versionEsperada !== void 0 && actual.version !== versionEsperada) return null;
      const nueva = actual.version + 1, t = ahora();
      let objeto = actual.objeto, bytes = null;
      if (cambios.estado !== void 0) ({ objeto, bytes } = await escribirEstado(id, nueva, cambios.estado));
      const sets = ["version = version + 1", "actualizado = ?", "autor = ?", "objeto = ?"];
      const args = [t, cambios.autor, objeto];
      if (bytes !== null) {
        sets.push("bytes = ?");
        args.push(bytes);
      }
      if (cambios.nombre !== void 0) {
        sets.push("nombre = ?");
        args.push(cambios.nombre);
      }
      const r = await DB.prepare(`UPDATE documentos SET ${sets.join(", ")} WHERE id = ? AND version = ?`).bind(...args, id, actual.version).run();
      if (!r.meta || r.meta.changes !== 1) {
        if (objeto !== actual.objeto) await R2.delete(objeto);
        return null;
      }
      await purgar(id, objeto);
      return { id, version: nueva, actualizado: t };
    },
    async eliminarDocumento(id) {
      await DB.prepare("DELETE FROM documentos WHERE id = ?").bind(id).run();
      const keys = (await listarVersiones(id)).map((o) => o.key);
      if (keys.length) await R2.delete(keys);
    }
  };
}
