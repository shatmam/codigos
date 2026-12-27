require('dotenv').config();
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { ImapFlow } = require("imapflow");
const { simpleParser } = require('mailparser');

const app = express();
const PORT = process.env.PORT || 3000;

app.set("trust proxy", 1);
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

// ================= CONFIGURACIÓN =================
const EMAIL_USER = process.env.EMAIL_USER; 
const EMAIL_PASS = process.env.EMAIL_PASS; 
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;
// Opción sin credenciales: enlace CSV de la hoja publicada (se limpian espacios, comillas y el nombre de la variable si se pegó por error)
const SHEET_CSV_URL = (process.env.SHEET_CSV_URL || "").trim().replace(/^SHEET_CSV_URL\s*=?\s*/, "").replace(/^["']+|["']+$/g, "").trim();
const SHEET_RANGE = process.env.SHEET_RANGE || "Clientes!A2:K1000"; // solo para la opción con credenciales
const DURACION_SESION_MS = 24 * 60 * 60 * 1000; // 24 horas
const REFRESCO_MS = 30 * 1000;                  // cada cuánto se relee la hoja

// Columnas de la hoja (empiezan en 0: A=0, B=1, C=2, D=3, E=4...)
const COL_NOMBRE = parseInt(process.env.COL_NOMBRE || "1", 10);    // B
const COL_TELEFONO = parseInt(process.env.COL_TELEFONO || "2", 10); // C
const COL_CORREO = parseInt(process.env.COL_CORREO || "4", 10);     // E

let TOKEN_SECRET = process.env.TOKEN_SECRET;
if (!TOKEN_SECRET) {
    TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
    console.log("⚠️ Falta TOKEN_SECRET en el .env: las sesiones se cerrarán cada vez que se reinicie el servidor.");
}
if (SHEET_CSV_URL) {
    console.log(`Enlace de la hoja detectado: ${SHEET_CSV_URL.slice(0, 45)}... (${SHEET_CSV_URL.length} caracteres)`);
    if (!/^https:\/\/docs\.google\.com\/spreadsheets\//.test(SHEET_CSV_URL)) {
        console.log("⚠️ El enlace de SHEET_CSV_URL no parece de Google Sheets: debe empezar con https://docs.google.com/spreadsheets/");
    }
}
if (!SHEET_CSV_URL && (!SPREADSHEET_ID || !process.env.GOOGLE_CREDENTIALS)) {
    console.log("⚠️ Falta SHEET_CSV_URL (o SPREADSHEET_ID + GOOGLE_CREDENTIALS): no se podrán leer los clientes autorizados.");
}

const SERVICIOS_VALIDOS = ["netflix", "disney", "hbo", "prime"];
const REGEX_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizarTel(t) {
    const d = (t || "").toString().replace(/\D/g, "");
    return d.length > 10 ? d.slice(-10) : d;
}

// ================= CLIENTES AUTORIZADOS (hoja de Google) =================
// Cada fila de la hoja es una cuenta de un cliente. Un mismo teléfono puede tener varias filas:
// sus correos asignados son todos los de sus filas. Para quitar a alguien, borra su fila.
let clientes = [];          // [{ telefono, nombre, correos: [...], activo: true }]
let ultimaCarga = 0;
let cargadoAlgunaVez = false;
let cargando = null;

// Convierte el texto de un CSV en filas (maneja comillas, comas y saltos de línea dentro de las celdas)
function parsearCSV(texto) {
    const filas = [];
    let fila = [], campo = "", comillas = false;
    for (let i = 0; i < texto.length; i++) {
        const ch = texto[i];
        if (comillas) {
            if (ch === '"') {
                if (texto[i + 1] === '"') { campo += '"'; i++; } else comillas = false;
            } else campo += ch;
        } else if (ch === '"') {
            comillas = true;
        } else if (ch === ",") {
            fila.push(campo); campo = "";
        } else if (ch === "\n" || ch === "\r") {
            if (ch === "\r" && texto[i + 1] === "\n") i++;
            fila.push(campo); filas.push(fila); fila = []; campo = "";
        } else campo += ch;
    }
    if (campo !== "" || fila.length) { fila.push(campo); filas.push(fila); }
    return filas;
}

async function leerFilasDeLaHoja() {
    // Opción 1 (sin credenciales): la hoja publicada en la web como CSV
    if (SHEET_CSV_URL) {
        const fetchFn = global.fetch || require("node-fetch");
        let respuesta;
        try {
            respuesta = await fetchFn(SHEET_CSV_URL);
        } catch (e) {
            const causa = (e.cause && (e.cause.code || e.cause.message)) || e.message;
            throw new Error("No se pudo abrir el enlace de la hoja (" + causa + ")");
        }
        if (!respuesta.ok) throw new Error("La hoja respondió con error " + respuesta.status);
        const texto = await respuesta.text();
        if (texto.trim().startsWith("<")) throw new Error("La hoja no está publicada como CSV");
        return parsearCSV(texto).slice(1); // se salta la fila de encabezados
    }

    // Opción 2 (con credenciales de Google)
    const { google } = require("googleapis");
    const auth = new google.auth.GoogleAuth({
        credentials: JSON.parse(process.env.GOOGLE_CREDENTIALS),
        scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"]
    });
    const sheets = google.sheets({ version: "v4", auth });
    const r = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: SHEET_RANGE });
    return r.data.values || [];
}

async function descargarClientes() {
    const filas = await leerFilasDeLaHoja();

    const porTel = new Map();
    for (const f of filas) {
        const tel = normalizarTel(f[COL_TELEFONO]);
        if (tel.length !== 10) continue;
        let c = porTel.get(tel);
        if (!c) {
            c = { telefono: tel, nombre: (f[COL_NOMBRE] || "").toString().trim() || "Cliente", correos: [], activo: true };
            porTel.set(tel, c);
        }
        const correo = (f[COL_CORREO] || "").toString().toLowerCase().trim();
        if (correo && REGEX_CORREO.test(correo) && !c.correos.includes(correo)) c.correos.push(correo);
    }
    return [...porTel.values()];
}

// Relee la hoja si ya pasaron REFRESCO_MS. Si falla, se conserva la última lista buena.
async function asegurarClientes() {
    if (Date.now() - ultimaCarga < REFRESCO_MS) return;
    if (!cargando) {
        cargando = descargarClientes()
            .then(lista => {
                clientes = lista;
                cargadoAlgunaVez = true;
                ultimaCarga = Date.now();
                console.log(`Clientes autorizados cargados: ${clientes.length}`);
            })
            .catch(e => {
                console.log("Error leyendo la hoja de clientes:", e.message);
                ultimaCarga = Date.now() - REFRESCO_MS + 5000; // reintenta en 5 segundos
            })
            .finally(() => { cargando = null; });
    }
    await cargando;
}

// ================= SESIONES (tokens firmados) =================
function firmarToken(payload) {
    const datos = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const firma = crypto.createHmac("sha256", TOKEN_SECRET).update(datos).digest("base64url");
    return `${datos}.${firma}`;
}

function verificarToken(token) {
    if (!token || typeof token !== "string") return null;
    const [datos, firma] = token.split(".");
    if (!datos || !firma) return null;
    const esperada = crypto.createHmac("sha256", TOKEN_SECRET).update(datos).digest("base64url");
    const a = Buffer.from(firma), b = Buffer.from(esperada);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const p = JSON.parse(Buffer.from(datos, "base64url").toString());
        if (!p.exp || p.exp < Date.now()) return null;
        return p;
    } catch (e) { return null; }
}

// ================= LÍMITES DE INTENTOS =================
const fallos = new Map();
function bloqueado(clave) {
    const ahora = Date.now();
    const reg = (fallos.get(clave) || []).filter(t => ahora - t < 15 * 60 * 1000);
    fallos.set(clave, reg);
    return reg.length >= 10;
}
function registrarFallo(clave) {
    const reg = fallos.get(clave) || [];
    reg.push(Date.now());
    fallos.set(clave, reg);
}

const peticiones = new Map();
function permitirPeticion(clave, max, ventanaMs) {
    const ahora = Date.now();
    const reg = (peticiones.get(clave) || []).filter(t => ahora - t < ventanaMs);
    if (reg.length >= max) { peticiones.set(clave, reg); return false; }
    reg.push(ahora);
    peticiones.set(clave, reg);
    return true;
}

// ================= MIDDLEWARE DE SESIÓN =================
async function requireCliente(req, res, next) {
    try {
        const auth = req.headers.authorization || "";
        const payload = verificarToken(auth.startsWith("Bearer ") ? auth.slice(7) : "");
        if (!payload) return res.status(401).json({ error: "Sesión no válida" });

        await asegurarClientes();
        if (!cargadoAlgunaVez) return res.status(503).json({ error: "No se pudo verificar tu número. Intenta de nuevo en un momento." });

        // Se revisa en cada consulta: si quitas la fila de la hoja, pierde el acceso en segundos
        const cliente = clientes.find(c => c.telefono === payload.tel);
        if (!cliente || !cliente.activo) return res.status(401).json({ error: "Número no autorizado" });
        req.cliente = cliente;
        next();
    } catch (e) {
        res.status(500).json({ error: "Error" });
    }
}

// ================= LOGIN DE CLIENTES (por teléfono) =================
app.post("/api/login", async (req, res) => {
    try {
        const clave = "login:" + req.ip;
        if (bloqueado(clave)) return res.status(429).json({ error: "Demasiados intentos. Intenta más tarde." });

        await asegurarClientes();
        if (!cargadoAlgunaVez) return res.status(503).json({ error: "No se pudo verificar tu número. Intenta de nuevo en un momento." });

        const tel = normalizarTel(req.body && req.body.telefono);
        const cliente = tel.length === 10 ? clientes.find(c => c.telefono === tel && c.activo) : null;
        if (!cliente) {
            registrarFallo(clave);
            return res.status(401).json({ error: "Este número no está autorizado. Contacta al administrador." });
        }
        const token = firmarToken({ tel: cliente.telefono, exp: Date.now() + DURACION_SESION_MS });
        res.json({ token, nombre: cliente.nombre, correos: cliente.correos });
    } catch (e) {
        res.status(500).json({ error: "Error" });
    }
});

app.get("/api/me", requireCliente, (req, res) => {
    res.json({ nombre: req.cliente.nombre, correos: req.cliente.correos });
});

// ================= CONSULTA DE CÓDIGOS =================
// Uso: /api/emails?servicio=netflix|disney|hbo|prime&correo=cuenta@correo.com  (requiere sesión)
app.get("/api/emails", requireCliente, async (req, res) => {
    if (!permitirPeticion("emails:" + req.cliente.telefono, 20, 60 * 1000)) {
        return res.status(429).json({ error: "Demasiadas consultas. Espera un momento." });
    }

    const servicio = (req.query.servicio || "").toString().toLowerCase().trim();
    const correoFiltro = (req.query.correo || "").toString().toLowerCase().trim();

    if (!SERVICIOS_VALIDOS.includes(servicio)) {
        return res.status(400).json({ error: "Servicio no válido" });
    }
    if (!correoFiltro || correoFiltro.length > 254 || !REGEX_CORREO.test(correoFiltro)) {
        return res.status(400).json({ error: "Correo no válido" });
    }
    // Solo puede consultar las cuentas que tiene en la hoja
    if (!req.cliente.correos.includes(correoFiltro)) {
        return res.status(403).json({ error: "Ese correo no está asignado a tu número" });
    }

    const client = new ImapFlow({
        host: "imap.gmail.com", port: 993, secure: true,
        auth: { user: EMAIL_USER, pass: EMAIL_PASS },
        logger: false, tls: { rejectUnauthorized: false }
    });

    try {
        await client.connect();
        await client.mailboxOpen('INBOX');

        let emailsParaMostrar = [];

        // Búsqueda general: últimos 15 de cada servicio. Consulta por correo: últimos 5.
        const limite = correoFiltro ? 5 : 15;

        // Revisamos los últimos 200 correos de la bandeja y filtramos aquí por remitente
        // (la búsqueda por remitente de Gmail va por palabras completas y puede dejar correos fuera)
        const recientes = [];
        const total = client.mailbox.exists;
        if (total > 0) {
            const desde = Math.max(1, total - 199);
            for await (let m of client.fetch(`${desde}:*`, { envelope: true })) {
                recientes.push({
                    seq: m.seq,
                    from: ((m.envelope.from && m.envelope.from[0] && m.envelope.from[0].address) || "").toLowerCase(),
                    to: (m.envelope.to || []).map(t => (t.address || "").toLowerCase().trim())
                });
            }
        }

        const buscarSeqs = (patrones) => recientes
            .filter(r => patrones.some(p => r.from.includes(p)) && (!correoFiltro || r.to.includes(correoFiltro)))
            .map(r => r.seq)
            .slice(-limite);

        const netflixSeqs = (!servicio || servicio === "netflix") ? buscarSeqs(["netflix"]) : [];
        const disneySeqs = (!servicio || servicio === "disney") ? buscarSeqs(["disney"]) : [];
        const hboSeqs = (!servicio || servicio === "hbo") ? buscarSeqs(["hbomax", "max.com", "hbo"]) : [];
        const primeSeqs = (!servicio || servicio === "prime") ? buscarSeqs(["amazon", "primevideo"]) : [];

        // Unimos todo y dejamos los más recientes primero
        let list = [...new Set([...netflixSeqs, ...disneySeqs, ...hboSeqs, ...primeSeqs])].sort((a, b) => b - a);
        console.log(`Correos encontrados: ${list.length}`);

        for (let seq of list) {
            let msg = await client.fetchOne(seq, { source: true, envelope: true });

            // Si se consulta por correo, solo pasan los dirigidos a esa cuenta
            const destinatarios = (msg.envelope.to || []).map(t => (t.address || "").toLowerCase().trim());
            if (correoFiltro && !destinatarios.includes(correoFiltro)) continue;

            let subject = (msg.envelope.subject || "").toLowerCase();
            let parsed = await simpleParser(msg.source);
            let htmlOriginal = parsed.html || parsed.textAsHtml || "";
            // Texto plano del correo; si solo viene en HTML, se le quitan las etiquetas
            let textoPlano = parsed.text || htmlOriginal.replace(/<style[\s\S]*?<\/style>|<[^>]+>/gi, " ");
            let contenido = textoPlano.toLowerCase();

            // Identificar de qué servicio viene el correo
            const remitente = ((msg.envelope.from && msg.envelope.from[0] && msg.envelope.from[0].address) || "").toLowerCase();
            const esNetflix = remitente.includes("netflix");
            const esDisney = remitente.includes("disney");
            const esHBO = remitente.includes("hbomax") || remitente.includes("max.com") || remitente.includes("hbo");
            const esPrime = remitente.includes("amazon") || remitente.includes("primevideo");

            // ¿Trae un código de 6 dígitos?
            const tieneCodigo6 = /(^|\D)\d{6}(\D|$)/.test(textoPlano + " " + subject);

            // Prime Video (Amazon): solo correos con código de 6 dígitos y mención de código / verificación / OTP
            const esAccesoUtilPrime = tieneCodigo6 && (
                subject.includes("código") || subject.includes("codigo") || subject.includes("code") || subject.includes("verific") || subject.includes("otp") ||
                contenido.includes("código") || contenido.includes("codigo") || contenido.includes("otp") || contenido.includes("verific")
            );

            // Netflix: "Aprueba la nueva solicitud de inicio de sesión" (trae un botón Aprobar, sin código)
            const esAprobacionNetflix = esNetflix && (
                subject.includes("aprueba") || subject.includes("solicitud de inicio de sesión") || subject.includes("solicitud de inicio de sesion") ||
                contenido.includes("enlace de inicio de sesión") || contenido.includes("enlace de inicio de sesion")
            );

            // Correos con código de 6 dígitos y asunto de código/verificación (Netflix, Disney, HBO Max, Prime):
            // pasan aunque hablen de "cambio" o "cuenta". Los de contraseña siguen bloqueados.
            const esCodigoVerificacion = (esPrime && esAccesoUtilPrime) || ((esNetflix || esDisney || esHBO) && tieneCodigo6 && (subject.includes("código") || subject.includes("codigo") || subject.includes("code") || subject.includes("verific") || subject.includes("acceso") || subject.includes("passcode") || subject.includes("otp")));

            // Los códigos de inicio de sesión ("Tu código de inicio de sesión...") sí deben pasar
            const esCodigoInicioSesion = (subject.includes("código") || subject.includes("codigo")) && (subject.includes("sesión") || subject.includes("sesion"));

            // Prime Video: el código de "Ayuda para la contraseña" también debe pasar
            const esCodigoPrime = esPrime && esAccesoUtilPrime;

            const esCorreoDeCambio = (!esCodigoPrime && (subject.includes("contraseña") || subject.includes("password") || contenido.includes("restablecer tu contraseña")))
                || (!(esCodigoVerificacion || esAprobacionNetflix) && (subject.includes("cambio") || subject.includes("cuenta") || (subject.includes("sesión") && !esCodigoInicioSesion) || contenido.includes("cambiar la información")));

            // Netflix: lo que ya pasaba + correos con código de 6 dígitos
            const esAccesoUtilNetflix = subject.includes("código") || subject.includes("codigo") || subject.includes("temporal") || subject.includes("hogar") || subject.includes("viaje") || tieneCodigo6 || esAprobacionNetflix;

            // Disney y HBO Max: correos con código de verificación / acceso
            const esAccesoUtilOtros = tieneCodigo6 || subject.includes("código") || subject.includes("codigo") || subject.includes("code") || subject.includes("verific") || subject.includes("acceso") || subject.includes("passcode");

            const esAccesoUtil = (esNetflix && esAccesoUtilNetflix) || ((esDisney || esHBO) && esAccesoUtilOtros) || (esPrime && esAccesoUtilPrime);

            console.log(`[REVISADO] de: ${remitente} | asunto: ${msg.envelope.subject} | pasa: ${esAccesoUtil && !esCorreoDeCambio} (util: ${esAccesoUtil}, cambio: ${esCorreoDeCambio})`);

            if (esAccesoUtil && !esCorreoDeCambio) {
                const correoDestino = (destinatarios[0] || "");

                const fechaRD = new Date(msg.envelope.date).toLocaleString('es-DO', {
                    timeZone: 'America/Santo_Domingo', hour: '2-digit', minute: '2-digit', hour12: true
                });

                emailsParaMostrar.push({ subject: msg.envelope.subject, date: fechaRD, to: correoDestino, html: htmlOriginal });
            }
        }
        await client.logout();
        res.json({ emails: emailsParaMostrar });
    } catch (error) {
        console.log("Error en el proceso:", error.message);
        if (client) await client.logout().catch(() => {});
        res.status(500).json({ error: "Error" });
    }
});

asegurarClientes();
app.listen(PORT, '0.0.0.0', () => { console.log("🚀 Monitor de Diagnóstico activo"); });
