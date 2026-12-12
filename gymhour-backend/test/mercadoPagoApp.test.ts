import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

// La vuelta de OAuth no llega a la base ni a Mercado Pago: el test solo mira los logs.
vi.mock('../src/services/mercadoPagoAccount.service.js', async importOriginal => {
  const original = await importOriginal<any>();
  return {
    ...original,
    completeConnection: vi.fn(async () => { throw new original.MercadoPagoConnectionError('STATE_INVALID'); }),
  };
});

import app from '../src/app.js';

afterEach(() => { vi.restoreAllMocks(); });

describe('webhook de Mercado Pago y límite general por IP', () => {
  it('los avisos no cuentan para el límite general: con más de 1000 seguidos ninguno responde 429', async () => {
    const statuses = new Set<number>();
    for (let i = 0; i < 1010; i += 1) {
      // Sin ID: se confirma con 200 sin procesar ni consultar nada.
      const response = await request(app).post('/pagos/webhooks/mercadopago').send({ type: 'payment' });
      statuses.add(response.status);
    }
    expect([...statuses]).toEqual([200]);

    // El resto de la API sigue con el límite, y los avisos no lo consumieron.
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
    expect(health.headers['ratelimit-remaining']).toBe('999');
  }, 60_000);
});

describe('logs del callback de OAuth', () => {
  it('no escribe el code ni el state en los logs', async () => {
    const written: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      written.push(String(chunk));
      return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);

    const response = await request(app).get('/pagos/mercadopago/oauth/callback?code=CODIGO-SECRETO&state=STATE-SECRETO');
    expect(response.status).toBe(302);
    await new Promise(resolve => setTimeout(resolve, 20));

    const log = written.join('');
    expect(log).toContain('/pagos/mercadopago/oauth/callback?[oculto]');
    expect(log).not.toContain('CODIGO-SECRETO');
    expect(log).not.toContain('STATE-SECRETO');
  });

  it('el resto de las URLs se siguen escribiendo completas', async () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write);
    await request(app).get('/health?x=1');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(written.join('')).toContain('/health?x=1');
  });
});
