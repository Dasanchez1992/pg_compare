'use strict';

/**
 * Introspección del esquema de una base de datos PostgreSQL.
 *
 * Consulta el catálogo con el driver `pg` (JavaScript puro, sin binarios
 * nativos) y devuelve un `Schema` normalizado listo para comparar.
 */

const { Client } = require('pg');

const { Schema } = require('./schema');

const CONNECT_TIMEOUT_MS = 10000;
const QUERY_TIMEOUT_MS = 120000;

// Tipos del usuario: enum ('e'), dominios ('d') y compuestos ('c'). Se dejan
// fuera los tipos fila implícitos de cada tabla y los array, que PostgreSQL
// crea solo. Los RANGE ('r') no se comparan: su CREATE no se puede reconstruir
// desde el catálogo sin rearmarlo a mano.
const TYPES_SQL = `
SELECT t.typname                                   AS name,
       t.typtype::text                             AS kind,
       format_type(t.typbasetype, t.typtypmod)     AS base_type,
       bt.typname                                  AS base_name,
       bn.nspname                                  AS base_schema,
       t.typnotnull                                AS not_null,
       t.typdefault                                AS default_value,
       (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder)
        FROM pg_enum e WHERE e.enumtypid = t.oid)  AS enum_values
FROM pg_type t
JOIN pg_namespace n        ON n.oid = t.typnamespace
LEFT JOIN pg_type bt       ON bt.oid = t.typbasetype
LEFT JOIN pg_namespace bn  ON bn.oid = bt.typnamespace
WHERE n.nspname = $1
  AND t.typtype IN ('e', 'd', 'c')
  AND (t.typrelid = 0
       OR (SELECT c.relkind FROM pg_class c WHERE c.oid = t.typrelid) = 'c')
ORDER BY t.typname;
`;

const DOMAIN_CHECKS_SQL = `
SELECT t.typname                     AS type_name,
       c.conname                     AS name,
       pg_get_constraintdef(c.oid)   AS definition
FROM pg_constraint c
JOIN pg_type t      ON t.oid = c.contypid
JOIN pg_namespace n ON n.oid = t.typnamespace
WHERE n.nspname = $1
ORDER BY t.typname, c.conname;
`;

const COMPOSITE_ATTRS_SQL = `
SELECT t.typname                                AS type_name,
       a.attname                                AS name,
       a.attnum                                 AS ordinal,
       format_type(a.atttypid, a.atttypmod)     AS data_type,
       at.typname                               AS attr_type,
       an.nspname                               AS attr_schema
FROM pg_type t
JOIN pg_class c      ON c.oid = t.typrelid AND c.relkind = 'c'
JOIN pg_attribute a  ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
JOIN pg_namespace n  ON n.oid = t.typnamespace
JOIN pg_type at      ON at.oid = a.atttypid
JOIN pg_namespace an ON an.oid = at.typnamespace
WHERE n.nspname = $1
ORDER BY t.typname, a.attnum;
`;

const TYPE_KIND = { e: 'enum', d: 'domain', c: 'composite' };

// Una partición no es una tabla suelta: sus columnas, índices y constraints
// vienen del padre. Por eso `NOT relispartition` en todas las consultas de
// tablas, y las particiones se leen aparte por sus límites.
const TABLES_SQL = `
SELECT c.relname                  AS name,
       pg_get_partkeydef(c.oid)   AS partition_by
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1
  AND c.relkind IN ('r', 'p')
  AND NOT c.relispartition
ORDER BY c.relname;
`;

const PARTITIONS_SQL = `
SELECT c.relname                                AS name,
       parent.relname                           AS parent,
       pg_get_expr(c.relpartbound, c.oid)       AS bounds,
       pg_get_partkeydef(c.oid)                 AS partition_by
FROM pg_class c
JOIN pg_namespace n     ON n.oid = c.relnamespace
JOIN pg_inherits i      ON i.inhrelid = c.oid
JOIN pg_class parent    ON parent.oid = i.inhparent
WHERE n.nspname = $1
  AND c.relispartition
  AND c.relkind IN ('r', 'p')   -- los índices particionados también heredan
ORDER BY c.relname;
`;

const COLUMNS_SQL = `
SELECT c.relname                                   AS table_name,
       a.attname                                   AS column_name,
       a.attnum                                    AS ordinal,
       format_type(a.atttypid, a.atttypmod)        AS data_type,
       a.attnotnull                                AS not_null,
       pg_get_expr(d.adbin, d.adrelid)             AS default_value,
       col_description(c.oid, a.attnum)            AS column_comment
FROM pg_attribute a
JOIN pg_class c      ON c.oid = a.attrelid
JOIN pg_namespace n  ON n.oid = c.relnamespace
LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE n.nspname = $1
  AND c.relkind IN ('r', 'p')
  AND NOT c.relispartition
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY c.relname, a.attnum;
`;

// Índices que NO respaldan un constraint (PK/UNIQUE los maneja la sección
// de constraints, para no duplicarlos).
const INDEXES_SQL = `
SELECT c.relname                AS table_name,
       i.relname                AS index_name,
       pg_get_indexdef(i.oid)   AS index_def
FROM pg_index x
JOIN pg_class c      ON c.oid = x.indrelid
JOIN pg_class i      ON i.oid = x.indexrelid
JOIN pg_namespace n  ON n.oid = c.relnamespace
WHERE n.nspname = $1
  AND c.relkind IN ('r', 'p', 'm')   -- las materializadas también los tienen
  AND NOT c.relispartition
  AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.oid)
ORDER BY c.relname, i.relname;
`;

// `ref_schema`/`ref_table` dicen a qué apunta una clave foránea. Se leen del
// catálogo en vez de sacarlos del texto de la definición, que habría que
// parsear con sus comillas y esquemas.
const CONSTRAINTS_SQL = `
SELECT c.relname                       AS table_name,
       con.conname                     AS constraint_name,
       con.contype                     AS constraint_type,
       pg_get_constraintdef(con.oid)   AS definition,
       fn.nspname                      AS ref_schema,
       fc.relname                      AS ref_table
FROM pg_constraint con
JOIN pg_class c           ON c.oid = con.conrelid
JOIN pg_namespace n       ON n.oid = c.relnamespace
LEFT JOIN pg_class fc     ON fc.oid = con.confrelid
LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
WHERE n.nspname = $1
  AND c.relkind IN ('r', 'p')
  AND NOT c.relispartition
ORDER BY c.relname, con.conname;
`;

// Vistas normales ('v') y materializadas ('m'): se leen juntas porque pueden
// depender unas de otras y hay que crearlas en orden.
const VIEWS_SQL = `
SELECT c.relname                       AS view_name,
       pg_get_viewdef(c.oid, true)     AS definition,
       c.relkind = 'm'                 AS materialized
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1
  AND c.relkind IN ('v', 'm')
ORDER BY c.relname;
`;

// De qué lee cada vista, dentro del mismo esquema: hace falta para crearlas en
// orden (una vista puede leer de otra).
const VIEW_DEPS_SQL = `
SELECT DISTINCT v.relname   AS view_name,
                ref.relname AS depends_on
FROM pg_rewrite r
JOIN pg_class v          ON v.oid = r.ev_class AND v.relkind IN ('v', 'm')
JOIN pg_namespace vn     ON vn.oid = v.relnamespace
JOIN pg_depend d         ON d.objid = r.oid
                        AND d.classid = 'pg_rewrite'::regclass
                        AND d.refclassid = 'pg_class'::regclass
JOIN pg_class ref        ON ref.oid = d.refobjid
JOIN pg_namespace rn     ON rn.oid = ref.relnamespace
WHERE vn.nspname = $1
  AND rn.nspname = $1
  AND ref.oid <> v.oid
ORDER BY 1, 2;
`;

// Solo las secuencias independientes: las que respaldan un `serial` o una
// columna de identidad las crea PostgreSQL con su tabla, y emitirlas aparte
// duplicaría el objeto.
const SEQUENCES_SQL = `
SELECT s.sequencename        AS name,
       s.data_type::text     AS data_type,
       s.start_value::text   AS start_value,
       s.min_value::text     AS min_value,
       s.max_value::text     AS max_value,
       s.increment_by::text  AS increment_by,
       s.cycle               AS cycle,
       s.cache_size::text    AS cache_size
FROM pg_sequences s
JOIN pg_class c     ON c.relname = s.sequencename AND c.relkind = 'S'
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = s.schemaname
WHERE s.schemaname = $1
  AND NOT EXISTS (
    SELECT 1 FROM pg_depend d
    WHERE d.classid = 'pg_class'::regclass
      AND d.objid = c.oid
      AND d.deptype IN ('a', 'i'))
ORDER BY s.sequencename;
`;

// `prokind` existe desde PostgreSQL 11; antes eran dos banderas. Se excluyen
// agregados y funciones de ventana: pg_get_functiondef no sabe describirlos.
const functionsSql = (serverVersion) => `
SELECT p.proname                                      AS name,
       pg_get_function_identity_arguments(p.oid)      AS args,
       p.prokind::text                                AS kind,
       pg_get_functiondef(p.oid)                      AS definition
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = $1
  AND ${serverVersion >= 110000 ? "p.prokind IN ('f', 'p')" : 'NOT p.proisagg AND NOT p.proiswindow'}
ORDER BY p.proname, 2;
`;

// `tgisinternal` deja fuera los triggers que PostgreSQL crea solo para hacer
// cumplir las claves foráneas: no son objetos del usuario.
const TRIGGERS_SQL = `
SELECT c.relname                        AS table_name,
       t.tgname                         AS name,
       pg_get_triggerdef(t.oid, true)   AS definition
FROM pg_trigger t
JOIN pg_class c      ON c.oid = t.tgrelid
JOIN pg_namespace n  ON n.oid = c.relnamespace
WHERE n.nspname = $1
  AND NOT t.tgisinternal
  AND c.relkind IN ('r', 'p')
  AND NOT c.relispartition
ORDER BY c.relname, t.tgname;
`;

const CONTYPE_LABEL = {
  p: 'PRIMARY KEY',
  f: 'FOREIGN KEY',
  u: 'UNIQUE',
  c: 'CHECK',
  x: 'EXCLUSION',
};

/** Cita un identificador para usarlo en una sentencia. */
function quoteIdentifier(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

/** Configuración del cliente `pg` a partir de una conexión guardada. */
function clientConfig(conn) {
  return {
    host: conn.host,
    port: Number(conn.port) || 5432,
    database: conn.dbname,
    user: conn.user,
    password: conn.password || '',
    ssl: conn.ssl ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    application_name: 'Comparador de BD',
  };
}

/** Abre una conexión, ejecuta `fn` y la cierra pase lo que pase. */
async function withClient(conn, fn) {
  const client = new Client(clientConfig(conn));
  // Si el servidor corta la conexión a mitad de una consulta, pg rechaza la
  // consulta en curso *y además* emite 'error' en el cliente. Sin un oyente,
  // ese evento se convierte en una excepción no capturada que tumba el proceso
  // principal. El rechazo de la consulta ya llega al usuario por el canal IPC,
  // así que aquí basta con escucharlo.
  client.on('error', () => { /* se informa a través de la consulta rechazada */ });
  await client.connect();
  try {
    // Con el search_path puesto, pg_get_viewdef y pg_get_triggerdef devuelven
    // los nombres sin calificar, que es lo que necesita un script pensado para
    // aplicarse sobre el esquema de destino.
    if (conn.schema) {
      await client.query(`SET search_path TO ${quoteIdentifier(conn.schema)}, pg_catalog`);
    }
    return await fn(client);
  } finally {
    await client.end().catch(() => { /* la conexión ya se fue */ });
  }
}

/** Lee la estructura del esquema configurado en la conexión. */
async function introspect(conn) {
  const schemaName = conn.schema || 'public';
  return withClient(conn, async (client) => {
    const schema = new Schema(schemaName);

    const types = await client.query(TYPES_SQL, [schemaName]);
    for (const row of types.rows) {
      const kind = TYPE_KIND[row.kind];
      schema.addType(row.name, {
        kind,
        values: row.enum_values || [],
        baseType: row.base_type,
        notNull: row.not_null,
        default: row.default_value,
        checks: [],
        attributes: [],
      });
      // Un dominio sobre otro tipo del esquema hay que crearlo después de él.
      if (kind === 'domain' && row.base_schema === schemaName) {
        schema.types.get(row.name).dependsOn.add(row.base_name);
      }
    }

    const domainChecks = await client.query(DOMAIN_CHECKS_SQL, [schemaName]);
    for (const row of domainChecks.rows) {
      const type = schema.types.get(row.type_name);
      if (type) type.checks.push({ name: row.name, definition: row.definition });
    }

    const attrs = await client.query(COMPOSITE_ATTRS_SQL, [schemaName]);
    for (const row of attrs.rows) {
      const type = schema.types.get(row.type_name);
      if (!type) continue;
      type.attributes.push({
        name: row.name, ordinal: row.ordinal, dataType: row.data_type,
      });
      if (row.attr_schema === schemaName && schema.types.has(row.attr_type)) {
        type.dependsOn.add(row.attr_type);
      }
    }

    const tables = await client.query(TABLES_SQL, [schemaName]);
    for (const row of tables.rows) {
      schema.addTable(row.name, row.partition_by);
    }

    const partitions = await client.query(PARTITIONS_SQL, [schemaName]);
    for (const row of partitions.rows) {
      schema.addPartition(row.name, row.parent, row.bounds, row.partition_by);
    }

    const columns = await client.query(COLUMNS_SQL, [schemaName]);
    for (const row of columns.rows) {
      schema.addColumn(row.table_name, row.column_name, {
        ordinal: row.ordinal,
        dataType: row.data_type,
        notNull: row.not_null,
        default: row.default_value,
        comment: row.column_comment,
      });
    }

    const indexes = await client.query(INDEXES_SQL, [schemaName]);
    for (const row of indexes.rows) {
      // pg_get_indexdef devuelve "ON ONLY tabla" para los índices de una tabla
      // particionada. Ejecutado tal cual crearía el índice solo en el padre y
      // marcado como no válido; sin ONLY se propaga a todas las particiones,
      // que es el estado que tiene la base de referencia.
      schema.addIndex(row.table_name, row.index_name,
        String(row.index_def).replace(/ ON ONLY /, ' ON '));
    }

    const constraints = await client.query(CONSTRAINTS_SQL, [schemaName]);
    for (const row of constraints.rows) {
      schema.addConstraint(
        row.table_name,
        row.constraint_name,
        CONTYPE_LABEL[row.constraint_type] || row.constraint_type,
        row.definition,
        row.ref_table ? { schema: row.ref_schema, table: row.ref_table } : null,
      );
    }

    const views = await client.query(VIEWS_SQL, [schemaName]);
    for (const row of views.rows) {
      // pg_get_viewdef ya devuelve la consulta terminada en punto y coma.
      schema.addView(row.view_name, String(row.definition).trim(), row.materialized);
    }

    const viewDeps = await client.query(VIEW_DEPS_SQL, [schemaName]);
    for (const row of viewDeps.rows) {
      schema.addViewDependency(row.view_name, row.depends_on);
    }

    const { rows: [server] } = await client.query(
      "SELECT current_setting('server_version_num')::int AS num",
    );
    const functions = await client.query(functionsSql(server.num), [schemaName]);
    for (const row of functions.rows) {
      schema.addFunction(row.name, row.args, {
        kind: row.kind === 'p' ? 'PROCEDURE' : 'FUNCTION',
        definition: String(row.definition).trim(),
      });
    }

    const triggers = await client.query(TRIGGERS_SQL, [schemaName]);
    for (const row of triggers.rows) {
      schema.addTrigger(row.table_name, row.name, String(row.definition).trim());
    }

    const sequences = await client.query(SEQUENCES_SQL, [schemaName]);
    for (const row of sequences.rows) {
      schema.addSequence(row.name, {
        dataType: row.data_type,
        start: row.start_value,
        min: row.min_value,
        max: row.max_value,
        increment: row.increment_by,
        cycle: row.cycle,
        cache: row.cache_size,
      });
    }

    return schema;
  });
}

/**
 * Prueba la conexión y comprueba que el esquema existe.
 * @returns {Promise<{ok: boolean, message: string}>}
 */
async function testConnection(conn) {
  const schemaName = conn.schema || 'public';
  try {
    return await withClient(conn, async (client) => {
      const { rows } = await client.query(
        `SELECT current_setting('server_version') AS version,
                EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS schema_exists`,
        [schemaName],
      );
      const { version, schema_exists: schemaExists } = rows[0];
      if (!schemaExists) {
        return {
          ok: false,
          message: `Conecta con PostgreSQL ${version}, pero el esquema "${schemaName}" no existe.`,
        };
      }
      return { ok: true, message: `Conexión exitosa · PostgreSQL ${version}` };
    });
  } catch (error) {
    return { ok: false, message: error.message };
  }
}

module.exports = { introspect, testConnection, clientConfig, CONTYPE_LABEL };
