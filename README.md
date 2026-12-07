# Comparador de Bases de Datos PostgreSQL

Aplicación de **escritorio** (Windows, macOS y Linux) que compara la
**estructura** de dos bases de datos PostgreSQL y genera el **script `ALTER`**
necesario para igualar BD1 con BD2.

Todo se ejecuta en la máquina de quien compara: no hay servidor, ni servicio
web, ni nada que instalar aparte de la propia aplicación. Se conecta a las
bases de datos que registres y, si lo dejas activado, consulta GitHub para
avisarte de versiones nuevas. Solo cuando pides un **análisis con IA** lee
Pull Requests en GitHub y envía las diferencias a la API de Claude (ver
[Análisis con IA](#análisis-con-ia-prs-de-odoo)); los datos de las tablas
nunca salen del equipo.

## Qué compara

- **Campos / columnas** (nuevas, faltantes y modificadas: tipo, NOT NULL, DEFAULT)
- **Comentarios de las columnas** (`COMMENT ON COLUMN`): los que faltan, los que
  cambiaron y los que sobran en BD1
- **Índices** (nuevos, faltantes y con definición diferente)
- **Constraints** (PRIMARY KEY, FOREIGN KEY, UNIQUE, CHECK, EXCLUSION),
  incluyendo los que existen en ambas bases pero con definición distinta
- **Tablas** completas que existen en una y no en otra, incluidas las
  **particionadas**: la tabla padre se crea con su `PARTITION BY` y cada
  partición cuelga de ella con sus límites (`FOR VALUES`, `DEFAULT`), incluso
  si están subparticionadas. Cambiar los límites de una partición se resuelve
  soltándola y volviéndola a enganchar, que no pierde datos
- **Vistas**: nuevas, sobrantes y con definición distinta. Las que cambian se
  actualizan con `CREATE OR REPLACE VIEW`, que no borra nada ni pierde los
  permisos; si cambió la lista de columnas PostgreSQL lo rechaza y, como el
  script va en una transacción, no queda nada a medias
- **Vistas materializadas**, con sus índices propios. No admiten
  `CREATE OR REPLACE`, así que la que cambia se borra y se rehace —y con ella
  sus índices, que el `DROP` se lleva por delante, por eso van dentro de la
  misma sentencia. Se crean **sin datos**, con un `REFRESH` comentado detrás:
  poblarlas puede tardar mucho y esa decisión es de quien aplica el script
- **Secuencias** independientes: se crean, se borran o se ajustan solo los
  atributos que cambiaron (tipo, incremento, mínimo, máximo, inicio, caché y
  ciclo). Las que respaldan un `serial` no se tocan: las crea PostgreSQL junto
  con su tabla
- **Funciones y procedimientos**, incluidas las sobrecargas: cada firma
  (`saludo(text)` y `saludo(integer)`) se compara por separado. Las que cambian
  se reemplazan con `CREATE OR REPLACE`
- **Tipos del usuario**: enum, dominios y tipos compuestos. De un enum se
  añaden los valores que falten, en su sitio (`ADD VALUE ... BEFORE`); de un
  dominio se ajustan `NOT NULL`, el `DEFAULT` y sus `CHECK`; de un compuesto,
  sus campos. Se crean antes que nada, y un dominio sobre otro tipo del esquema
  va detrás de aquel
- **Triggers** de usuario: nuevos, sobrantes y con definición distinta. Los que
  cambian se recrean con `DROP` + `CREATE`, porque `CREATE OR REPLACE TRIGGER`
  no existe antes de PostgreSQL 14. Los triggers internos que PostgreSQL crea
  para las claves foráneas no se tocan

Además puedes **guardar N conexiones** y seleccionarlas para comparar.

### Qué no compara todavía

Conviene saberlo antes de confiar en un "no hay diferencias": **los tipos
RANGE, las extensiones y los permisos** no se comparan.

Algunas diferencias PostgreSQL no permite resolverlas con un `ALTER`: quitarle
un valor a un enum, cambiar el tipo base de un dominio o convertir un tipo en
otra clase. Esas salen marcadas como **Manual** y su "SQL" es la explicación de
qué habría que hacer; el script no las aplica.

De las particiones se comparan sus límites, no sus objetos propios: columnas,
índices y constraints se heredan del padre, así que se comparan ahí. Si le has
añadido a una partición un índice suyo, ese no se ve.

Otra cosa a tener en cuenta: si las dos conexiones apuntan a esquemas con
**nombres distintos** (por ejemplo `public` contra `ventas`), las definiciones
de índices y funciones vienen calificadas con el esquema de origen, porque así
las devuelve PostgreSQL. Comparar el mismo nombre de esquema en dos bases —lo
habitual— no tiene ese problema.

## Cómo funciona la dirección de la comparación

- **BD1 = destino** (la que se quiere modificar)
- **BD2 = referencia** (la estructura deseada)

El script generado transforma **BD1** para que quede igual a **BD2**.
Las sentencias destructivas (`DROP TABLE`, `DROP COLUMN`, `DROP INDEX`,
`DROP CONSTRAINT`) se generan **comentadas** por seguridad: revísalas y
descoméntalas si realmente quieres aplicarlas. Los índices y constraints
con definición diferente se recrean (DROP + CREATE sin comentar), ya que
no implican pérdida de datos.

El script va envuelto en `BEGIN; ... COMMIT;` y fija
`SET LOCAL search_path` al esquema de BD1, así las sentencias aplican
sobre el esquema correcto aunque no sea `public`.

Las particiones se emiten detrás de su tabla padre, y una subpartición detrás
de la suya.

El orden del script respeta las dependencias: los tipos del usuario primero de
todo, luego secuencias y funciones
(una columna puede tener `DEFAULT nextval(...)` o llamar a una función), luego
las tablas con sus índices y constraints, después los triggers —que necesitan su
tabla y su función— y al final las vistas; entre vistas —normales y
materializadas juntas—, la que lee de otra va después.

El script incluye `SET LOCAL check_function_bodies = false`, igual que hace
`pg_dump`: sin eso, una función SQL que lea de una tabla que el propio script
crea más abajo fallaría al validarse su cuerpo.

Las tablas nuevas se crean **en orden de dependencias**: si una apunta a otra
por clave foránea, la referenciada va primero. Cuando dos tablas se
referencian entre sí no existe tal orden, así que la clave foránea que cierra
el ciclo sale del `CREATE TABLE` y se añade con un `ALTER TABLE` después de
crear ambas. Una tabla que se referencia a sí misma (`jefe_id` apuntando a la
propia tabla) no necesita nada de esto y se queda dentro de su `CREATE`.

## Instalación

Descarga el instalador de tu sistema (`.exe`, `.dmg`, `.AppImage` o `.deb`)
y ábrelo. No hace falta Python, ni Node, ni un servidor local.

Para trabajar sobre el código:

```bash
npm install
npm start          # abre la aplicación
npm test           # pruebas del comparador y del almacén
```

Requisitos de desarrollo: Node.js 20 o superior.

## Uso

1. Ve a **Conexiones → Nueva conexión** y registra tus bases (host, puerto,
   base, usuario, contraseña, esquema). Usa **Probar** para validar.
2. Compara de una de estas dos formas:
   - **Comparar (ad hoc)**: selecciona **BD1** (destino) y **BD2** (referencia)
     para una comparación puntual.
   - **Proyectos** (página de inicio): guarda un par BD1/BD2 con nombre y
     ejecuta la comparación con un clic cada vez que la necesites.
3. En el resultado, revisa la grilla de diferencias (filtrable por nombre,
   tabla, tipo y estado) y **marca con los checkboxes** los cambios que
   quieres incluir. Vienen todos marcados.
   - El script se arma con **lo marcado**, no con lo que muestra el filtro:
     al lado de *Objetos* siempre se ve `N de M marcados`, y el botón dice
     **Generar script (N)**.
   - Con un filtro puesto, **Marcar solo lo filtrado** deja marcado justo lo
     que se ve (por ejemplo, una sola tabla) y desmarca el resto. Si quedan
     filas marcadas que el filtro esconde, sale un aviso con el botón
     **Desmarcar los ocultos**.
   - *Marcar todo* y *Desmarcar todo* alcanzan a todas las filas; la casilla
     de la cabecera, solo a las que se están viendo.
4. Pulsa **Generar script** y luego **guárdalo como `.sql`** o cópialo.

Cada comparación se guarda en el **Historial**: puedes volver a abrirla
(con el script y la selección que dejaste), **re-ejecutarla** sobre las
mismas bases para obtener un resultado fresco, o eliminarla.

Atajos: `Ctrl/Cmd+N` nueva conexión, `Ctrl/Cmd+D` nueva comparación,
`Ctrl/Cmd+S` guardar el script, `Ctrl/Cmd+,` configuración y
`Ctrl/Cmd+1..5` para moverse entre secciones.

## Análisis con IA (PRs de Odoo)

Cuando la base de referencia (BD2) trae, además de lo que quieres pasar,
muchos cambios de otros desarrollos, la comparación saca todo mezclado y
alguien tiene que separar a mano lo que corresponde. El análisis con IA hace
ese filtro: le das los Pull Requests de Odoo que quieres aplicar y Claude deja
marcadas solo las diferencias que esos PRs explican.

1. En **Configuración** guarda la **clave de la API de Claude** y elige el
   modelo (por defecto Claude Opus 5.5, el más preciso para este filtro). Si
   los repositorios son privados, guarda también tu **usuario y token de
   GitHub** (token personal con lectura de *Pull requests* y *Contents*). El
   **repositorio por defecto** es opcional: con él basta escribir `#123`.
   **Probar clave** y **Probar GitHub** validan los datos sin gastar tokens.
2. Abre una comparación y, en **Análisis con IA**, escribe los PRs, uno por
   línea: `https://github.com/empresa/repo/pull/123`, `empresa/repo#123` o
   `#123`.
3. Pulsa **Analizar con IA**. La app lee los PRs en GitHub y le manda a Claude
   su código y la lista de diferencias. Claude conoce cómo Odoo traduce el
   código a la base (`_name` → tabla, campos almacenados → columnas, Many2one
   → columna + clave foránea, Many2many → tabla `_rel`, `index=True`,
   `_sql_constraints`, vistas de `init()`, migraciones, campos `x_` definidos
   en XML…) y responde qué diferencias aplicar y por qué.

El resultado:

- **El script ya generado** con la selección de la IA. Cada sentencia lleva
  delante, comentado, el PR y el motivo por el que entró. Se guarda como
  siempre con **Guardar .sql**.
- **El análisis**: un resumen, qué cambia cada PR en la base, la lista de lo
  que se aplica (con su PR y motivo), lo **dudoso** —que no entra en el
  script y queda para revisar—, lo **esperado y no encontrado** (cambios que
  el PR debería producir y no aparecen: o BD1 ya los tiene o BD2 no tiene el
  PR aplicado) y los **riesgos** (NOT NULL sobre tablas con datos, cambios de
  tipo…). **Copiar análisis** lo deja en el portapapeles en texto plano.
- En la grilla aparece la columna **IA** (Aplicar / Revisar / —), con su
  filtro, y la selección queda como la dejó la IA: se puede retocar a mano
  y volver a generar el script.

Por seguridad la IA **elige filas, nunca escribe SQL**: el script sigue
saliendo del catálogo de PostgreSQL, igual que sin IA. Lo que la IA no
menciona queda fuera y lo que marca como dudoso tampoco entra. Además la app
comprueba las dependencias de lo elegido y avisa si, por ejemplo, una clave
foránea apunta a una tabla nueva que quedó fuera, o un trigger usa una
función nueva que no se incluyó.

### DDL adicional sugerido (opcional)

El script copia la estructura de BD2, pero no lo que Odoo hace con los datos
al instalar un módulo. El caso típico: un campo `Boolean` nuevo en una tabla
con registros. `ADD COLUMN` deja `NULL` en las filas que ya existen, mientras
que Odoo las habría llenado con `false`.

Si marcas **Sugerir DDL adicional** antes de analizar, la IA revisa las tablas
de lo que se aplica y propone SQL para esos casos: rellenar un Boolean o un
campo con `default=`, `SET NOT NULL` en un `required=True`, un índice que
falta… Cada sugerencia lleva la tabla, el PR y el motivo.

Este SQL sí lo escribe la IA, así que tiene estas salvaguardas:

- Solo se aceptan sugerencias sobre tablas de diferencias que se aplican.
- Solo se acepta `ALTER TABLE`, `UPDATE` con `WHERE`, `CREATE INDEX` y
  `COMMENT ON`. Se descarta, con aviso, cualquier `DROP` que no sea
  `DROP DEFAULT` o `DROP NOT NULL`, y cualquier `DELETE` o `TRUNCATE`.
- Nada entra solo. Marcas las sugerencias que quieras y pulsas **Generar
  script**. Van al final del script, después de crear las columnas, y las que
  no marcaste quedan comentadas como referencia.

Qué se envía a Anthropic: la lista de diferencias (nombres de objetos, tipos
y, para vistas, funciones y triggers, su definición) y, de cada PR, el
título, la descripción y el diff de los archivos que pueden cambiar la base
(Python, SQL y XML que definen modelos o campos); del resto de archivos solo
el nombre. **Nunca los datos de las tablas.** Si el código de los PRs es muy
grande se recorta y el análisis lo avisa. Cada análisis consume tokens de la
cuenta de la clave; el resultado muestra cuántos.

## Cómo está hecha

```
electron/            proceso principal (Node): ventana, menú y acceso a datos
  core/diff.js       comparación de esquemas y generación del script ALTER
  core/introspect.js lectura del catálogo de PostgreSQL (driver `pg`)
  core/analyzer.js   análisis con IA: filtra las diferencias según los PRs
  core/github.js     lectura de Pull Requests de GitHub
  core/store.js      almacén local en JSON (conexiones, proyectos, historial)
  core/secrets.js    cifrado de contraseñas con el llavero del sistema
  ipc.js             operaciones que la interfaz puede pedir
renderer/            interfaz (HTML/CSS/JS sin dependencias ni compilación)
test/                pruebas con el runner de Node
build/               icono y recursos de empaquetado
```

La interfaz corre aislada: sin acceso a Node ni al sistema de archivos, y
solo puede pedir las operaciones declaradas en `electron/preload.js`. El
acceso a PostgreSQL y al disco ocurre siempre en el proceso principal.

## Aviso de versiones nuevas

La aplicación mira si hay una versión más reciente publicada en el
repositorio: al arrancar y cada seis horas mientras esté abierta. Cuando la
hay, aparece un aviso arriba con el archivo que corresponde a tu sistema
(el instalador en Windows, el AppImage en Linux, el dmg en macOS), un enlace
a las novedades y un **Ahora no** que silencia esa versión concreta. Si la
ventana no está a la vista, además sale una notificación del sistema.

Con **Descargar e instalar** la app se actualiza sola, según cómo la
tengas instalada:

| Instalación | Qué hace |
| --- | --- |
| Instalador de Windows | Ejecuta el instalador nuevo en silencio y vuelve a abrir la app. |
| Portable de Windows | Guarda el `.exe` nuevo junto al actual y abre ese. |
| AppImage | Reemplaza el archivo `.AppImage` y vuelve a abrir la app. |
| `.deb` | Abre el paquete con el instalador del sistema (pide contraseña). |

Nunca lo hace por su cuenta: la comprobación periódica solo avisa. El botón
**Verificar actualizaciones** de la cabecera comprueba en el momento y, si
hay una versión nueva, la descarga e instala directamente.

Desde **Ayuda** también puedes lanzar la comprobación (*Buscar
actualizaciones…*) o desactivar el aviso (*Avisarme de versiones nuevas*).
Es la única conexión que la aplicación hace por su cuenta fuera de tus bases
de datos: una consulta de lectura a la API pública de GitHub, sin enviar
ningún dato tuyo (el análisis con IA también sale a la red, pero solo cuando
lo pides).
Usa la pila de red de Chromium, así que respeta el proxy y los certificados
configurados en el sistema.

## Dónde se guardan los datos

| Sistema | Carpeta |
| --- | --- |
| Windows | `%APPDATA%\pg-compare-desktop` |
| macOS | `~/Library/Application Support/pg-compare-desktop` |
| Linux | `~/.config/pg-compare-desktop` |

Contiene `data.json` (conexiones, proyectos, ajustes —incluidas la clave de
Claude y el token de GitHub— e índice del historial), `runs/<id>.json` (el
resultado de cada comparación y su análisis con IA), `window-state.json` y
`logs/app.log`. Se abre desde **Archivo → Abrir carpeta de datos**.
Desinstalar la aplicación no borra esa carpeta.

## Construir los instaladores

```bash
npm run dist          # instalador del sistema actual
npm run pack          # solo la carpeta de la app, sin instalador
npm run icon          # regenera build/icon.png
```

Salidas: `.dmg`/`.zip` (macOS), `.exe` NSIS y portable (Windows),
`.AppImage` y `.deb` (Linux), en `dist/`. macOS hay que construirlo en macOS
(y conviene firmar y notarizar); Windows se puede construir desde Linux o WSL
si hay `wine` instalado.

## Ejecutarlo en Windows con WSL

Dos caminos, según dónde estén las bases de datos.

### 1. Dentro de WSL (rápido para desarrollar)

Windows 11 muestra la ventana con WSLg sin configurar nada; en Windows 10
hace falta un servidor X (VcXsrv) y exportar `DISPLAY`.

```bash
npm install
npm start
```

Si la ventana no abre, casi siempre faltan librerías del sistema. Este
comando dice exactamente cuáles:

```bash
ldd node_modules/electron/dist/electron | grep "not found"
```

En Ubuntu 24.04 suele bastar con:

```bash
sudo apt install -y libnss3 libgbm1 libxshmfence1 libgtk-3-0t64 \
  libasound2t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64
```

(en Ubuntu 22.04 los mismos paquetes van sin el sufijo `t64`). Si el sandbox
de Chromium se queja, arranca con `npm start -- --no-sandbox`.

> **Ojo con la red:** desde WSL2, `localhost` es la propia WSL, no Windows.
> Si PostgreSQL corre en Windows o solo es accesible desde allí, usa la IP del
> host (`ip route show default | awk '{print $3}'`) en vez de `localhost`, o
> mejor usa el ejecutable nativo del punto 2.

### 2. Ejecutable nativo de Windows (para usarlo de verdad)

**Sin wine** — genera la aplicación lista para usar, sin instalador:

```bash
npm run pack:win
```

Deja `dist/win-unpacked/` con `Comparador de BD.exe` dentro. Esa carpeta se
copia a donde quieras en Windows (`/mnt/c/...`) y se abre con doble clic:
no necesita WSL, ni wine, ni Node instalados.

**Con instalador** — electron-builder usa NSIS, que son binarios de 32 bits,
así que wine necesita soporte i386 (no basta con `wine64`):

```bash
sudo dpkg --add-architecture i386
sudo apt update
sudo apt install -y wine32 wine64
npm run dist:win
```

Produce `dist/Comparador de BD Setup <versión>.exe` y la versión portable.
Si `npm run dist:win` falla con `failed to load ... ntdll.dll` o
`syswow64`, es exactamente eso: falta el wine de 32 bits.

La tercera opción es instalar Node.js en Windows y ejecutar `npm install` y
`npm run dist:win` desde PowerShell, sin wine de por medio.

### 3. Sin compilar nada: dejar que lo haga GitHub

El repositorio trae un flujo de trabajo (`.github/workflows/build.yml`) que
compila en Windows y en Linux:

- **A demanda**: pestaña *Actions* → *Compilar aplicación* → *Run workflow*.
  Al terminar, los ejecutables quedan descargables como *artifacts* de esa
  ejecución.
- **Como release**: al empujar una etiqueta se publica una release con los
  instaladores adjuntos.

  ```bash
  git tag v2.0.0 && git push origin v2.0.0
  ```

> Ejecutar el `.exe` **dentro de wine** no funciona bien (Chromium necesita
> DirectComposition, que wine no implementa). No importa: en Windows corre
> de forma nativa. Wine aquí solo sirve para *construir* el instalador.

## Notas

- Las contraseñas, la clave de Claude y el token de GitHub se guardan
  cifrados con el llavero del sistema (Keychain, DPAPI, libsecret/kwallet).
  Si el sistema no ofrece llavero, la aplicación lo avisa en la barra
  inferior y los guarda en texto plano.
- Marca **Conectar con SSL** en la conexión si el servidor exige cifrado.
- Solo se compara el esquema indicado en cada conexión. Lo que no se compara
  (tipos RANGE, extensiones y permisos) está en *Qué no compara todavía*.
- La comparación de índices/constraints usa el texto de `pg_get_indexdef` /
  `pg_get_constraintdef`: si las dos bases corren versiones muy distintas de
  PostgreSQL pueden aparecer falsos positivos por diferencias de formato.
- Versiones anteriores de este proyecto eran una app web en Django. El
  comparador es el mismo, portado a JavaScript; el historial de git conserva
  aquella versión.

## Autor

**Danilo Sánchez** — [perfil en LinkedIn](https://www.linkedin.com/in/danilo-s%C3%A1nchez-34a391126/)
