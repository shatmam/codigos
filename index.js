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

app.get("/api/emails", async (req, res) => {
    const client = new ImapFlow({
        host: "imap.gmail.com", port: 993, secure: true,
        auth: { user: EMAIL_USER, pass: EMAIL_PASS },
        logger: false, tls: { rejectUnauthorized: false }
    });

    try {
        await client.connect();
        await client.mailboxOpen('INBOX');

        let emailsParaMostrar = [];

        // Buscamos correos de Netflix, Disney y HBO Max (últimos 15 de cada uno)
        const buscarSeqs = async (texto) => ((await client.search({ from: texto })) || []).slice(-15);

        const netflixSeqs = await buscarSeqs("netflix");
        const disneySeqs = await buscarSeqs("disney");
        const hboSeqs = [...new Set([...(await buscarSeqs("hbomax")), ...(await buscarSeqs("max.com"))])];

        // Unimos todo y dejamos los más recientes primero
        let list = [...new Set([...netflixSeqs, ...disneySeqs, ...hboSeqs])].sort((a, b) => b - a);
        console.log(`Correos encontrados: ${list.length}`);

        for (let seq of list) {
            let msg = await client.fetchOne(seq, { source: true, envelope: true });
            let subject = (msg.envelope.subject || "").toLowerCase();
            let parsed = await simpleParser(msg.source);
            let contenido = (parsed.text || "").toLowerCase();
            let htmlOriginal = parsed.html || parsed.textAsHtml || "";

            // Identificar de qué servicio viene el correo
            const remitente = ((msg.envelope.from && msg.envelope.from[0] && msg.envelope.from[0].address) || "").toLowerCase();
            const esNetflix = remitente.includes("netflix");
            const esDisney = remitente.includes("disney");
            const esHBO = remitente.includes("hbomax") || remitente.includes("max.com") || remitente.includes("hbo");

            // ¿Trae un código de 6 dígitos?
            const tieneCodigo6 = /(^|\D)\d{6}(\D|$)/.test(parsed.text || subject);

            const esCorreoDeCambio = subject.includes("cambio") || subject.includes("cuenta") || subject.includes("contraseña") || subject.includes("password") || subject.includes("sesión") || contenido.includes("cambiar la información") || contenido.includes("restablecer tu contraseña");

            // Netflix: lo que ya pasaba + correos con código de 6 dígitos
            const esAccesoUtilNetflix = subject.includes("código") || subject.includes("codigo") || subject.includes("temporal") || subject.includes("hogar") || subject.includes("viaje") || tieneCodigo6;

            // Disney y HBO Max: correos con código de verificación / acceso
            const esAccesoUtilOtros = tieneCodigo6 || subject.includes("código") || subject.includes("codigo") || subject.includes("code") || subject.includes("verific") || subject.includes("acceso") || subject.includes("passcode");

            const esAccesoUtil = (esNetflix && esAccesoUtilNetflix) || ((esDisney || esHBO) && esAccesoUtilOtros);

            if (esAccesoUtil && !esCorreoDeCambio) {
                const correoDestino = (msg.envelope.to[0].address || "").toLowerCase().trim();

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
