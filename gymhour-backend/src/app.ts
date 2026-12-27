// Cargar .env ANTES que cualquier otro import: en ESM los imports se evalúan primero,
// y módulos como auth.service leen process.env a nivel de módulo (fail-closed de JWT_SECRET).
import 'dotenv/config';
import cors from "cors";
import express from 'express';
import type { RequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import helmet, { contentSecurityPolicy } from "helmet";
import type { HelmetOptions } from "helmet";
import morgan from 'morgan';
import { dirname, join } from 'path';
import swaggerUi from 'swagger-ui-express';
import { fileURLToPath } from 'url';
import { swaggerDocument } from './docs/swagger.js';
import adminRoutes from './routes/admin.Routes.js';
import aiRoutes from './routes/ai.Routes.js';
import asistenciaRoutes from './routes/asistencia.Routes.js';
import authRoutes from './routes/auth.Routes.js';
import claseRoutes from './routes/clase.Routes.js';
import cronRoutes from './routes/cron.Routes.js';
import cuotaRoutes from './routes/cuota.Routes.js';
import ejercicioRoutes from "./routes/ejercicio.Routes.js";
import ejercicioMedicionRoutes from './routes/ejercicioMedicion.Routes.js';
import gastoRoutes from './routes/gasto.Routes.js';
import grupoUsuarioRoutes from './routes/grupoUsuario.Routes.js';
import historicoEjercicioRoutes from './routes/historicoMedicion.Routes.js';
import planRoutes from './routes/plan.Routes.js';
import rutinaRoutes from './routes/rutina.Routes.js';
import turnoRoutes from './routes/turno.Routes.js';
import userRouter from './routes/user.Routes.js';
import tenantRouter from './routes/tenant.Routes.js';
import platformRouter from './routes/platform.Routes.js';
import billingRouter from './routes/billing.Routes.js';
import mercadoPagoRouter from './routes/mercadoPago.Routes.js';

const MERCADOPAGO_WEBHOOK_PATH = '/pagos/webhooks/mercadopago';
const MERCADOPAGO_OAUTH_CALLBACK_PATH = '/pagos/mercadopago/oauth/callback';

// :=)
const app = express();
const helmetMiddleware = helmet as unknown as (options?: Readonly<HelmetOptions>) => RequestHandler;
// Seguridad básicaaaa
app.set('trust proxy', 1);
app.use(
    helmetMiddleware({
        contentSecurityPolicy: {
            directives: {
                ...contentSecurityPolicy.getDefaultDirectives(),
                "script-src": ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com"],
                "img-src": ["'self'", "data:", "validator.swagger.io"],
                "style-src": ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com"],
            },
        },
    })
);
app.use(express.json({ verify: (req, _res, buffer) => {
    if (req.url?.startsWith('/billing/webhooks/rebill')) (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
} }));
app.use(cors({
    origin: (origin, callback) => {
        if (!origin) { callback(null, true); return; }
        const allowed = new Set([
            process.env.FRONTEND_URL || 'http://localhost:3001',
            process.env.PLATFORM_FRONTEND_URL || 'http://localhost:3001',
        ]);
        if (process.env.NODE_ENV === 'development') {
            allowed.add('http://localhost:3000');
            allowed.add('http://127.0.0.1:3000');
        }
        callback(null, allowed.has(origin));
    },
    credentials: true,
    // Con este ID, un error registrado en gymhour-signal se encuentra en los logs HTTP de Railway.
    exposedHeaders: ['X-Railway-Request-Id'],
}));
// El callback de OAuth de Mercado Pago trae el `code` y el `state` en la URL: no se escriben en los logs.
morgan.token('url', (req: express.Request) => {
    const url = req.originalUrl || req.url;
    return url.startsWith(MERCADOPAGO_OAUTH_CALLBACK_PATH) ? url.replace(/\?.*$/, '?[oculto]') : url;
});
app.use(morgan('dev'));

// Límite general por IP. Las rutas sensibles agregan límites más estrictos.
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, 
    max: 1000,
    message: "Demasiadas peticiones desde esta IP, por favor intente más tarde.",
    standardHeaders: true,
    legacyHeaders: false,
    // Mercado Pago avisa desde pocas IPs, con 2 a 4 avisos por pago: con el límite general se perderían avisos
    // en los picos. El webhook se protege con la firma, que se valida antes de cualquier consulta.
    skip: (req) => req.path === MERCADOPAGO_WEBHOOK_PATH,
});

app.use(limiter);

// Reconstruir __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 1) Sirve estáticos desde /public
app.use(express.static(join(__dirname, '..', 'public')));

// 2) Swagger UI cargando el esquema en memoria
const swaggerOptions = {
    customCssUrl: 'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/4.18.3/swagger-ui.min.css',
    customJs: [
        'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/4.18.3/swagger-ui-bundle.js',
        'https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/4.18.3/swagger-ui-standalone-preset.js'
    ]
};

app.use(
    '/api-docs',
    swaggerUi.serve,
    swaggerUi.setup(swaggerDocument, swaggerOptions)
);

// Endpoint liviano para Railway y otros healthchecks.
app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
});

// Rutas
app.use('/usuarios', userRouter);
app.use('/usuarios/asistencias', asistenciaRoutes);
app.use('/admin', adminRoutes);
app.use('/ai', aiRoutes);
app.use('/auth', authRoutes);
app.use('/tenant', tenantRouter);
app.use('/platform', platformRouter);
app.use('/billing', billingRouter);
app.use('/pagos', mercadoPagoRouter);
app.use('/clase', claseRoutes);
app.use('/turnos', turnoRoutes);
app.use('/rutinas', rutinaRoutes);
app.use('/grupos-usuarios', grupoUsuarioRoutes);
app.use('/ejercicios-resultados', ejercicioMedicionRoutes);
app.use('/historicoEjercicio', historicoEjercicioRoutes);
app.use('/cuotas', cuotaRoutes);
app.use('/planes', planRoutes);
app.use('/ejercicios', ejercicioRoutes);
app.use('/gastos', gastoRoutes);
app.use('/cron', cronRoutes);

app.use('*', (req, res) => {
    res.status(404).send('Ruta no encontrada');
});

export default app;
