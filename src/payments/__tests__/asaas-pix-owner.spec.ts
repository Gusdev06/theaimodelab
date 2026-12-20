import { AsaasController } from '../asaas.controller';

const controllerFor = (externalReference: string | null | undefined) =>
  new AsaasController(
    { checkPaymentStatus: jest.fn(async () => ({ id: 'pay_1', status: 'PAID', amountCents: 100, externalReference })) } as never,
    {} as never,
    {} as never,
    {} as never,
  );

describe('status do PIX', () => {
  const charge = JSON.stringify({ userId: 'ana', packageId: 'p' });

  it('a dona vê; outra conta recebe 404', async () => {
    await expect(controllerFor(charge).getPixStatus('ana', 'pay_1')).resolves.toEqual({ status: 'PAID', paid: true });
    await expect(controllerFor(charge).getPixStatus('bia', 'pay_1')).rejects.toMatchObject({ status: 404 });
  });

  it.each([null, undefined, '', 'texto solto', '{"packageId":"p"}', 'null'])('cobrança sem dono gravado segue como antes: %s', async (reference) => {
    await expect(controllerFor(reference).getPixStatus('ana', 'pay_1')).resolves.toMatchObject({ paid: true });
  });
});
