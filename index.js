require('dotenv').config();
const express = require("express");
const path = require("path");
const fs = require("fs");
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
const ADMIN_KEY = process.env.ADMIN_KEY;   // clave para el panel de administración (/admin.html)
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data", "clientes.json");
const DURACION_SESION_MS = 24 * 60 * 60 * 1000; // 24 horas

let TOKEN_SECRET = process.env.TOKEN_SECRET;
if (!TOKEN_SECRET) {
    TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
    console.log("⚠️ Falta TOKEN_SECRET en el .env: las sesiones se cerrarán cada vez que se reinicie el servidor.");
}
if (!ADMIN_KEY) console.log("⚠️ Falta ADMIN_KEY en el .env: el panel de administración está desactivado.");

const SERVICIOS_VALIDOS = ["netflix", "disney", "hbo", "prime"];
const REGEX_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ================= CLIENTES AUTORIZADOS =================
// Cada cliente: { telefono (10 dígitos), nombre, correos: [cuentas asignadas], activo, creado }
// Si "correos" está vacío, el cliente puede consultar cualquier correo.
let clientes = [];

function cargarClientes() {
    try { clientes = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")); }
    catch (e) { clientes = []; }
}

function guardarClientes() {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = DATA_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(clientes, null, 2));
    fs.renameSync(tmp, DATA_FILE);
}

function normalizarTel(t) {
    const d = (t || "").toString().replace(/\D/g, "");
    return d.length > 10 ? d.slice(-10) : d;
}

// Devuelve la lista de correos limpia, o null si alguno no es válido
function limpiarCorreos(lista) {
    const arr = Array.isArray(lista) ? lista : (lista || "").toString().split(/[,\s;]+/);
    const limpios = [...new Set(arr.map(c => (c || "").toString().toLowerCase().trim()).filter(Boolean))];
    if (limpios.length > 20 || limpios.some(c => c.length > 254 || !REGEX_CORREO.test(c))) return null;
    return limpios;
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

// ================= MIDDLEWARES =================
function requireCliente(req, res, next) {
    const auth = req.headers.authorization || "";
    const payload = verificarToken(auth.startsWith("Bearer ") ? auth.slice(7) : "");
    if (!payload) return res.status(401).json({ error: "Sesión no válida" });
    // Se revisa en cada consulta: si lo desactivas o borras, pierde el acceso al instante
    const cliente = clientes.find(c => c.telefono === payload.tel);
    if (!cliente || !cliente.activo) return res.status(401).json({ error: "Número no autorizado" });
    req.cliente = cliente;
    next();
}

function requireAdmin(req, res, next) {
    if (!ADMIN_KEY) return res.status(503).json({ error: "Administración desactivada (falta ADMIN_KEY)" });
    const clave = "admin:" + req.ip;
    if (bloqueado(clave)) return res.status(429).json({ error: "Demasiados intentos. Intenta más tarde." });
    const enviada = (req.headers["x-admin-key"] || "").toString();
    const a = crypto.createHash("sha256").update(enviada).digest();
    const b = crypto.createHash("sha256").update(ADMIN_KEY).digest();
    if (!crypto.timingSafeEqual(a, b)) {
        registrarFallo(clave);
        return res.status(401).json({ error: "Clave incorrecta" });
    }
    next();
}

// ================= LOGIN DE CLIENTES (por teléfono) =================
app.post("/api/login", (req, res) => {
    const clave = "login:" + req.ip;
    if (bloqueado(clave)) return res.status(429).json({ error: "Demasiados intentos. Intenta más tarde." });

    const tel = normalizarTel(req.body && req.body.telefono);
    const cliente = tel.length === 10 ? clientes.find(c => c.telefono === tel && c.activo) : null;
    if (!cliente) {
        registrarFallo(clave);
        return res.status(401).json({ error: "Este número no está autorizado. Contacta al administrador." });
    }
    const token = firmarToken({ tel: cliente.telefono, exp: Date.now() + DURACION_SESION_MS });
    res.json({ token, nombre: cliente.nombre, correos: cliente.correos });
});

app.get("/api/me", requireCliente, (req, res) => {
    res.json({ nombre: req.cliente.nombre, correos: req.cliente.correos });
});

// ================= ADMINISTRACIÓN DE CLIENTES =================
app.get("/api/admin/clientes", requireAdmin, (req, res) => {
    res.json({ clientes });
});

app.post("/api/admin/clientes", requireAdmin, (req, res) => {
    const tel = normalizarTel(req.body.telefono);
    const nombre = (req.body.nombre || "").toString().trim().slice(0, 60);
    const correos = limpiarCorreos(req.body.correos);
    if (tel.length !== 10) return res.status(400).json({ error: "Teléfono no válido (deben ser 10 dígitos)" });
    if (!nombre) return res.status(400).json({ error: "Falta el nombre" });
    if (!correos) return res.status(400).json({ error: "Alguno de los correos no es válido" });
    if (clientes.some(c => c.telefono === tel)) return res.status(409).json({ error: "Ese número ya está registrado" });

    const nuevo = { telefono: tel, nombre, correos, activo: true, creado: new Date().toISOString() };
    clientes.push(nuevo);
    guardarClientes();
    res.json(nuevo);
});

app.put("/api/admin/clientes/:telefono", requireAdmin, (req, res) => {
    const cliente = clientes.find(c => c.telefono === normalizarTel(req.params.telefono));
    if (!cliente) return res.status(404).json({ error: "No existe ese número" });

    if (req.body.nombre !== undefined) {
        const nombre = req.body.nombre.toString().trim().slice(0, 60);
        if (!nombre) return res.status(400).json({ error: "Falta el nombre" });
        cliente.nombre = nombre;
    }
    if (req.body.correos !== undefined) {
        const correos = limpiarCorreos(req.body.correos);
        if (!correos) return res.status(400).json({ error: "Alguno de los correos no es válido" });
        cliente.correos = correos;
    }
    if (typeof req.body.activo === "boolean") cliente.activo = req.body.activo;

    guardarClientes();
    res.json(cliente);
});

app.delete("/api/admin/clientes/:telefono", requireAdmin, (req, res) => {
    const tel = normalizarTel(req.params.telefono);
    const antes = clientes.length;
    clientes = clientes.filter(c => c.telefono !== tel);
    if (clientes.length === antes) return res.status(404).json({ error: "No existe ese número" });
    guardarClientes();
    res.json({ ok: true });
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
    // Si el cliente tiene cuentas asignadas, solo puede consultar esas
    if (req.cliente.correos.length > 0 && !req.cliente.correos.includes(correoFiltro)) {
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

cargarClientes();
app.listen(PORT, '0.0.0.0', () => { console.log("🚀 Monitor de Diagnóstico activo"); });
