require('dotenv').config();
const express = require("express");
const path = require("path");
const { ImapFlow } = require("imapflow");
const { simpleParser } = require('mailparser');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));

// ================= CONFIGURACIÓN =================
const EMAIL_USER = process.env.EMAIL_USER; 
const EMAIL_PASS = process.env.EMAIL_PASS; 

const SERVICIOS_VALIDOS = ["netflix", "disney", "hbo", "prime"];
const REGEX_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Uso:
//   /api/emails                                  -> búsqueda general (como antes)
//   /api/emails?servicio=netflix&correo=a@b.com  -> solo ese servicio y solo ese correo
app.get("/api/emails", async (req, res) => {
    const servicio = (req.query.servicio || "").toString().toLowerCase().trim();
    const correoFiltro = (req.query.correo || "").toString().toLowerCase().trim();

    if (servicio && !SERVICIOS_VALIDOS.includes(servicio)) {
        return res.status(400).json({ error: "Servicio no válido" });
    }
    if (correoFiltro && (correoFiltro.length > 254 || !REGEX_CORREO.test(correoFiltro))) {
        return res.status(400).json({ error: "Correo no válido" });
    }
    if (servicio && !correoFiltro) {
        return res.status(400).json({ error: "Falta el correo de la cuenta" });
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

            // Correos con código de 6 dígitos y asunto de código/verificación (Netflix, Disney, HBO Max, Prime):
            // pasan aunque hablen de "cambio" o "cuenta". Los de contraseña siguen bloqueados.
            const esCodigoVerificacion = (esPrime && esAccesoUtilPrime) || ((esNetflix || esDisney || esHBO) && tieneCodigo6 && (subject.includes("código") || subject.includes("codigo") || subject.includes("code") || subject.includes("verific") || subject.includes("acceso") || subject.includes("passcode") || subject.includes("otp")));

            // Los códigos de inicio de sesión ("Tu código de inicio de sesión...") sí deben pasar
            const esCodigoInicioSesion = (subject.includes("código") || subject.includes("codigo")) && (subject.includes("sesión") || subject.includes("sesion"));

            // Prime Video: el código de "Ayuda para la contraseña" también debe pasar
            const esCodigoPrime = esPrime && esAccesoUtilPrime;

            const esCorreoDeCambio = (!esCodigoPrime && (subject.includes("contraseña") || subject.includes("password") || contenido.includes("restablecer tu contraseña")))
                || (!esCodigoVerificacion && (subject.includes("cambio") || subject.includes("cuenta") || (subject.includes("sesión") && !esCodigoInicioSesion) || contenido.includes("cambiar la información")));

            // Netflix: lo que ya pasaba + correos con código de 6 dígitos
            const esAccesoUtilNetflix = subject.includes("código") || subject.includes("codigo") || subject.includes("temporal") || subject.includes("hogar") || subject.includes("viaje") || tieneCodigo6;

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

app.listen(PORT, '0.0.0.0', () => { console.log("🚀 Monitor de Diagnóstico activo"); });
