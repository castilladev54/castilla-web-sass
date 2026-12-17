import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Sale } from '@inventory/shared';

import ReceivablesManager from './ReceivablesManager';
import {
  useSalesQuery,
  useRegisterCustomerPayment,
  type RegisterCustomerPaymentResponse,
} from '../hooks/queries/useSaleQueries';
import { useExchangeRateQuery } from '../hooks/queries/useExchangeRateQueries';

// Polyfill crypto.randomUUID for JSDOM environments where it may be missing
if (typeof crypto === 'undefined' || !(crypto as any).randomUUID) {
  (globalThis as any).crypto = { randomUUID: () => 'test-idempotency-key' };
}

vi.mock('../hooks/queries/useSaleQueries', () => ({
  useSalesQuery: vi.fn(),
  useRegisterCustomerPayment: vi.fn(),
}));

vi.mock('../hooks/queries/useExchangeRateQueries', () => ({
  useExchangeRateQuery: vi.fn(),
}));

const mockRefetch = vi.fn();
const mockMutateAsync = vi.fn();

type ReceivableSale = Sale & {
  paid_amount?: string;
  remaining_balance?: string;
};

const sale: ReceivableSale = {
  _id: 'sale-001' as Sale['_id'],
  total_amount: '100.00',
  exchange_rate: null,
  payment_method: 'Efectivo',
  status: 'pending',
  sold_by: null,
  customer_id: {
    _id: 'customer-001',
    name: 'Cliente de prueba',
  },
  branch_id: 'branch-001' as Sale['branch_id'],
  items: [],
  is_credit_sale: true,
  createdAt: '2026-11-01T12:00:00.000Z',
  paid_amount: '30.00',
  remaining_balance: '70.00',
};

function createPaymentResponse(options: {
  currency?: 'USD' | 'VES';
  amountReceived?: string;
  amountAppliedUsd?: string;
  exchangeRate?: string | null;
  exchangeRateType?: 'BCV' | 'COMERCIAL' | 'NO_APLICA';
  remainingBalance?: string;
  isDuplicate?: boolean;
} = {}): RegisterCustomerPaymentResponse {
  const {
    currency = 'USD',
    amountReceived = '25.50',
    amountAppliedUsd = '25.50',
    exchangeRate = null,
    exchangeRateType = 'NO_APLICA',
    remainingBalance = '44.50',
    isDuplicate = false,
  } = options;

  const amountParts = amountAppliedUsd.split('.');
  const amountCents =
    BigInt(amountParts[0] || '0') * 100n +
    BigInt((amountParts[1] || '').padEnd(2, '0').slice(0, 2));

  const commissionCents = (amountCents * 850n + 5000n) / 10000n;
  const commissionAmountUSD =
    `${commissionCents / 100n}.${(commissionCents % 100n).toString().padStart(2, '0')}`;

  const date = '2026-12-16T04:47:29.248Z';

  return {
    success: true,
    message: 'Abono registrado exitosamente.',
    payment: {
      _id: 'payment-001',
      sale_id: String(sale._id),
      customer_id: 'customer-001',
      business_owner_id: 'owner-001',
      shift_id: 'shift-001',
      received_by: 'employee-001',
      amount_received: amountReceived,
      currency,
      amount_applied_usd: amountAppliedUsd,
      exchange_rate: exchangeRate,
      exchange_rate_type: exchangeRateType,
      payment_method: 'Efectivo',
      idempotency_key: 'test-idempotency-key',
      date,
      createdAt: date,
      updatedAt: date,
    },
    sale,
    remainingBalance,
    commission: {
      percentage: '8.50',
      amountUSD: commissionAmountUSD,
    },
    isDuplicate,
  };
}

function configureSalesQuery(
  overrides: Record<string, unknown> = {},
) {
  vi.mocked(useSalesQuery).mockReturnValue({
    data: {
      sales: [sale],
      total: 1,
      totalPages: 1,
      currentPage: 1,
    },
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: mockRefetch,
    ...overrides,
  } as unknown as ReturnType<typeof useSalesQuery>);
}

afterEach(() => {
  cleanup();
});

describe('ReceivablesManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configureSalesQuery();
    vi.mocked(useRegisterCustomerPayment).mockReturnValue({
      mutateAsync: mockMutateAsync,
      isPending: false,
    } as unknown as ReturnType<typeof useRegisterCustomerPayment>);
    vi.mocked(useExchangeRateQuery).mockReturnValue({
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useExchangeRateQuery>);
  });

  it('renderiza las cuentas pendientes con sus saldos', () => {
    render(<ReceivablesManager />);
    expect(
      screen.getByRole('heading', { name: 'Cuentas por Cobrar' })
    ).not.toBeNull();
    expect(screen.getByText('Cliente de prueba')).not.toBeNull();
    expect(screen.getByText('$100.00')).not.toBeNull();
    expect(screen.getByText('$30.00')).not.toBeNull();
    expect(screen.getByText('$70.00')).not.toBeNull();
    expect(
      screen.getByRole('button', { name: 'Registrar abono' })
    ).not.toBeNull();
  });

  it('consulta las cuentas saldadas al cambiar de pestaña', async () => {
    render(<ReceivablesManager />);
    const tablist = screen.getByRole('tablist');
    fireEvent.click(
      within(tablist).getByRole('tab', { name: 'Saldadas' })
    );
    await waitFor(() => {
      expect(useSalesQuery).toHaveBeenLastCalledWith({
        page: 1,
        limit: 10,
        status: 'completed',
        is_credit_sale: true,
      });
    });
  });

  it('muestra el error y permite reintentar la consulta', () => {
    configureSalesQuery({
      isError: true,
      data: {
        sales: [],
        total: 0,
        totalPages: 1,
        currentPage: 1,
      },
    });
    render(<ReceivablesManager />);
    expect(
      screen.getByText(/No se pudieron actualizar las cuentas por cobrar/)
    ).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('conserva los datos anteriores y advierte si falla la actualización', () => {
    configureSalesQuery({ isError: true });
    render(<ReceivablesManager />);
    expect(screen.getByText('Cliente de prueba')).not.toBeNull();
    expect(
      screen.getByText(/datos anteriores, que podrían estar desactualizados/)
    ).not.toBeNull();
  });

  it('muestra el estado vacío cuando no existen cuentas pendientes', () => {
    configureSalesQuery({
      data: {
        sales: [],
        total: 0,
        totalPages: 1,
        currentPage: 1,
      },
    });
    render(<ReceivablesManager />);
    expect(
      screen.getByText('No hay cuentas pendientes.')
    ).not.toBeNull();
    expect(
      screen.getByText('Las ventas a crédito aparecerán aquí.')
    ).not.toBeNull();
  });

  // New tests
  it('abre y cierra el modal de registro de abono', async () => {
    render(<ReceivablesManager />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Registrar abono' })
    );
    expect(
      screen.getByRole('heading', { name: 'Registrar abono' })
    ).not.toBeNull();
    expect(screen.getByLabelText('Importe recibido')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'Registrar abono' })
      ).toBeNull();
    });
  });

  it('rechaza un importe inválido sin registrar el abono', async () => {
    render(<ReceivablesManager />);

    fireEvent.click(
      screen.getByRole('button', { name: 'Registrar abono' })
    );

    fireEvent.change(screen.getByLabelText('Importe recibido'), {
      target: { value: '0' },
    });

    fireEvent.click(
      screen.getByRole('button', { name: 'Confirmar abono' })
    );

    expect(
      await screen.findByText(
        'Ingresa un importe mayor que cero con máximo dos decimales.'
      ),
    ).not.toBeNull();

    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(mockRefetch).not.toHaveBeenCalled();
  });


  // New test: successful USD payment
  it('registra correctamente un abono en USD', async () => {
    mockMutateAsync.mockResolvedValueOnce(
      createPaymentResponse({
        amountReceived: '25.50',
        amountAppliedUsd: '25.50',
        remainingBalance: '44.50',
      }),
    );

    render(<ReceivablesManager />);

    fireEvent.click(
      screen.getByRole('button', { name: 'Registrar abono' })
    );

    fireEvent.change(screen.getByLabelText('Importe recibido'), {
      target: { value: '25.50' },
    });

    fireEvent.click(
      screen.getByRole('button', { name: 'Confirmar abono' })
    );

    await waitFor(() => {
      expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    });

    const payload = mockMutateAsync.mock.calls[0]?.[0];

    expect(payload).toEqual({
      saleId: sale._id,
      amountReceived: '25.50',
      currency: 'USD',
      paymentMethod: 'Efectivo',
      exchangeRate: undefined,
      exchangeRateType: 'NO_APLICA',
      idempotencyKey: expect.any(String),
    });

    expect(
      screen.getByRole('heading', { name: 'Comprobante de abono' }),
    ).not.toBeNull();

    expect(screen.getByText('Abono confirmado')).not.toBeNull();
    expect(
      screen.getByText('Aplicado a la deuda en USD'),
    ).not.toBeNull();

    expect(screen.getByText('payment-001')).not.toBeNull();
    expect(screen.getByText('$44.50')).not.toBeNull();
    const receiptHeading = screen.getByRole('heading', {
      name: 'Comprobante de abono',
    });

    const receiptDialog = receiptHeading.closest('dialog');

    expect(receiptDialog).not.toBeNull();

    const receipt = within(receiptDialog as HTMLElement);

    const baseRow = receipt.getByText('Base del abono').parentElement;
    expect(baseRow?.textContent).toContain('$25.50');

    const percentageRow = receipt.getByText('Porcentaje de comisión').parentElement;
    expect(percentageRow?.textContent?.replace(/\s/g, '')).toContain('8.50%');

    const commissionRow = receipt.getByText('Comisión generada').parentElement;
    expect(commissionRow?.textContent).toContain('$2.17');

    expect(
      within(receiptDialog as HTMLElement).getByText('Cliente de prueba'),
    ).not.toBeNull();

    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'Registrar abono' })
      ).toBeNull();
    });
  });

  it('rechaza un abono en VES si no existe tasa comercial manual', async () => {
    const mockRateRefetch = vi.fn().mockResolvedValue({
      data: {
        rate: '450.00',
        is_manual_override: false,
      },
      error: null,
    });

    vi.mocked(useExchangeRateQuery).mockReturnValue({
      refetch: mockRateRefetch,
    } as unknown as ReturnType<typeof useExchangeRateQuery>);

    render(<ReceivablesManager />);

    fireEvent.click(
      screen.getByRole('button', { name: 'Registrar abono' }),
    );

    fireEvent.change(screen.getByLabelText('Importe recibido'), {
      target: { value: '100,00' },
    });

    fireEvent.change(screen.getByLabelText('Moneda recibida'), {
      target: { value: 'VES' },
    });

    fireEvent.click(
      screen.getByRole('button', { name: 'Confirmar abono' }),
    );

    expect(
      await screen.findByText(
        'No existe una tasa comercial vigente. Actualiza la tasa antes de registrar el abono.',
      ),
    ).not.toBeNull();

    expect(mockRateRefetch).toHaveBeenCalledTimes(1);
    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it('rechaza un importe con formato inválido para VES', async () => {
    render(<ReceivablesManager />);

    fireEvent.click(
      screen.getByRole('button', { name: 'Registrar abono' }),
    );

    fireEvent.change(screen.getByLabelText('Moneda recibida'), {
      target: { value: 'VES' },
    });

    fireEvent.change(screen.getByLabelText('Importe recibido'), {
      target: { value: '100.00' },
    });

    fireEvent.click(
      screen.getByRole('button', { name: 'Confirmar abono' }),
    );

    expect(
      await screen.findByText(
        'Ingresa un importe en formato venezolano. Ejemplo: 10.123,56.',
      ),
    ).not.toBeNull();

    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it('registra correctamente un abono en VES convirtiendo formato venezolano a canónico', async () => {
    mockMutateAsync.mockResolvedValueOnce(
      createPaymentResponse({
        currency: 'VES',
        amountReceived: '10123.56',
        amountAppliedUsd: '22.50',
        exchangeRate: '450.00',
        exchangeRateType: 'COMERCIAL',
        remainingBalance: '47.50',
      }),
    );

    const mockRateRefetch = vi.fn().mockResolvedValue({
      data: {
        rate: '450.00',
        is_manual_override: true,
      },
      error: null,
    });

    vi.mocked(useExchangeRateQuery).mockReturnValue({
      refetch: mockRateRefetch,
    } as unknown as ReturnType<typeof useExchangeRateQuery>);

    render(<ReceivablesManager />);

    fireEvent.click(
      screen.getByRole('button', { name: 'Registrar abono' }),
    );

    fireEvent.change(screen.getByLabelText('Moneda recibida'), {
      target: { value: 'VES' },
    });

    expect(screen.getByPlaceholderText('0,00')).not.toBeNull();

    fireEvent.change(screen.getByLabelText('Importe recibido'), {
      target: { value: '10.123,56' },
    });

    fireEvent.click(
      screen.getByRole('button', { name: 'Confirmar abono' }),
    );

    await waitFor(() => {
      expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    });

    const payload = mockMutateAsync.mock.calls[0]?.[0];

    expect(payload).toEqual({
      saleId: sale._id,
      amountReceived: '10123.56',
      currency: 'VES',
      paymentMethod: 'Efectivo',
      exchangeRate: '450.00',
      exchangeRateType: 'COMERCIAL',
      idempotencyKey: expect.any(String),
    });
  });
  it('reintenta un abono VES incierto con el mismo payload y sin consultar otra vez la tasa', async () => {
    const networkError = Object.assign(
      new Error('Network Error'),
      { isAxiosError: true },
    );

    mockMutateAsync
      .mockRejectedValueOnce(networkError)
      .mockResolvedValueOnce(
        createPaymentResponse({
          currency: 'VES',
          amountReceived: '10123.56',
          amountAppliedUsd: '22.50',
          exchangeRate: '450.00',
          exchangeRateType: 'COMERCIAL',
          remainingBalance: '47.50',
        }),
      );

    const mockRateRefetch = vi.fn().mockResolvedValue({
      data: {
        rate: '450.00',
        is_manual_override: true,
      },
      error: null,
    });

    vi.mocked(useExchangeRateQuery).mockReturnValue({
      refetch: mockRateRefetch,
    } as unknown as ReturnType<typeof useExchangeRateQuery>);

    render(<ReceivablesManager />);

    fireEvent.click(
      screen.getByRole('button', { name: 'Registrar abono' }),
    );

    fireEvent.change(screen.getByLabelText('Moneda recibida'), {
      target: { value: 'VES' },
    });

    fireEvent.change(screen.getByLabelText('Importe recibido'), {
      target: { value: '10.123,56' },
    });

    fireEvent.click(
      screen.getByRole('button', { name: 'Confirmar abono' }),
    );

    expect(
      await screen.findByText(
        'No se pudo confirmar el resultado del abono. Reintenta sin modificar los datos.',
      ),
    ).not.toBeNull();

    const amountInput = screen.getByLabelText('Importe recibido');
    const currencySelect = screen.getByLabelText('Moneda recibida');
    const retryButton = screen.getByRole('button', {
      name: 'Reintentar abono',
    });

    expect((amountInput as HTMLInputElement).disabled).toBe(true);
    expect((currencySelect as HTMLSelectElement).disabled).toBe(true);
    expect((retryButton as HTMLButtonElement).disabled).toBe(false);
    expect(mockRateRefetch).toHaveBeenCalledTimes(1);

    fireEvent.click(retryButton);

    await waitFor(() => {
      expect(mockMutateAsync).toHaveBeenCalledTimes(2);
    });

    expect(mockMutateAsync.mock.calls[1]?.[0]).toEqual(
      mockMutateAsync.mock.calls[0]?.[0],
    );

    expect(mockRateRefetch).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(
        screen.queryByRole('heading', { name: 'Registrar abono' }),
      ).toBeNull();
    });
  });
  it('muestra los snapshots históricos de vendedor y comisión', () => {
    configureSalesQuery({
      data: {
        sales: [
          {
            ...sale,
            employee_name_snapshot: 'Soto Rosa',
            commission_percentage_snapshot: '10.00',
          },
          {
            ...sale,
            _id: 'sale-002' as Sale['_id'],
            employee_name_snapshot: 'María Pérez',
            commission_percentage_snapshot: '0.00',
          },
          {
            ...sale,
            _id: 'sale-003' as Sale['_id'],
            employee_name_snapshot: null,
            commission_percentage_snapshot: null,
          },
        ],
        total: 3,
        totalPages: 1,
        currentPage: 1,
      },
    });

    render(<ReceivablesManager />);

    expect(screen.getByText('Soto Rosa')).not.toBeNull();
    expect(screen.getByText('10.00%')).not.toBeNull();

    expect(screen.getByText('María Pérez')).not.toBeNull();
    expect(screen.getByText('0.00%')).not.toBeNull();

    expect(screen.getAllByText('No disponible')).toHaveLength(2);
  });

});
