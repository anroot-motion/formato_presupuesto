-- =============================================================================
-- Generador de Propuestas — esquema para Cloudflare D1 (SQLite)
-- Actualizado el 2026-12-15: coincide con la base de producción mc-propuestaenlinea-db
-- (acceso con cuentas de Axis y bloqueo de edición). Para una base nueva:
--   npx wrangler d1 execute mc-propuestaenlinea-db --remote --file=sql/esquema-d1.sql
-- El contenido completo de cada documento vive en R2 (binding DOCS).
-- =============================================================================

-- quién puede usar el generador (la contraseña vive en Axis, no aquí)
CREATE TABLE IF NOT EXISTS usuarios (
  correo     TEXT PRIMARY KEY,
  nombre     TEXT NOT NULL,
  activo     INTEGER NOT NULL DEFAULT 1,
  creado     TEXT NOT NULL,
  creado_por TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documentos (
  id               TEXT PRIMARY KEY,     -- UUID
  nombre           TEXT NOT NULL UNIQUE,
  autor            TEXT NOT NULL,        -- correo de quien guardó por última vez
  version          INTEGER NOT NULL DEFAULT 1,
  objeto           TEXT NOT NULL,        -- llave en R2 de la versión vigente
  bytes            INTEGER,              -- tamaño del JSON
  creado           TEXT NOT NULL,
  actualizado      TEXT NOT NULL,
  bloqueado_por    TEXT,                 -- correo de quien lo tiene abierto para editar
  bloqueado_nombre TEXT,
  bloqueado_hasta  TEXT                  -- ISO; el bloqueo caduca a los 15 min sin renovar
);

CREATE INDEX IF NOT EXISTS documentos_actualizado_idx ON documentos (actualizado DESC);
