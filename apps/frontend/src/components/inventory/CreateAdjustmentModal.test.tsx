import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Branch,
  BranchId,
  BusinessOwnerId,
  CategoryId,
  Product,
  ProductId,
} from '@inventory/shared';
import toast from 'react-hot-toast';
import CreateAdjustmentModal from './CreateAdjustmentModal';
import { useCreateAdjustment } from '../../hooks/queries/useAdjustmentQueries';
import { useAllProductsForPOS } from '../../hooks/queries/useProductQueries';
import { useBranchesQuery } from '../../hooks/queries/useBranchQueries';
import { useAuthStore } from '../../store/authStore';

vi.mock('../BarcodeScanner', () => ({
  default: ({
    isOpen,
    onClose,
    onScan,
  }: {
    isOpen: boolean;
    onClose: () => void;
    onScan: (code: string) => void;
  }) =>
    isOpen ? (
      <div data-testid="barcode-scanner-mock">
        <button type="button" onClick={() => onScan('7593333333333')}>
          Simular escaneo válido
        </button>
        <button type="button" onClick={() => onScan('0000000000000')}>
          Simular escaneo inexistente
        </button>
        <button type="button" onClick={onClose}>
          Cerrar escáner mock
        </button>
      </div>
    ) : null,
}));

vi.mock('../../hooks/queries/useAdjustmentQueries', () => ({
  useCreateAdjustment: vi.fn(),
}));

vi.mock('../../hooks/queries/useProductQueries', () => ({
  useAllProductsForPOS: vi.fn(),
}));

vi.mock('../../hooks/queries/useBranchQueries', () => ({
  useBranchesQuery: vi.fn(),
}));

vi.mock('../../store/authStore', () => ({
  useAuthStore: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({
  default: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

const branch1Id = 'branch-1' as BranchId;
const branch2Id = 'branch-2' as BranchId;
const ownerId = 'owner-1' as BusinessOwnerId;

const mockBranches: Branch[] = [
  {
    _id: branch1Id,
    name: 'Sucursal Central',
    owner_id: ownerId,
    is_active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  {
    _id: branch2Id,
    name: 'Sucursal Norte',
    owner_id: ownerId,
    is_active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const mockProducts: Product[] = [
  {
    _id: 'prod-1' as ProductId,
    id: 'prod-1' as ProductId,
    name: 'Harina PAN 1kg',
    description: 'Harina precocida',
    barcode: '7591111111111',
    price: '1.50',
    category: 'cat-1' as CategoryId,
    unit_type: 'unidad',
    user: ownerId,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    __v: 0,
    totalStock: '18',
    branchInventories: [
      {
        _id: 'inv-1',
        branch_id: branch1Id,
        product_id: 'prod-1' as ProductId,
        stock: '10',
        min_stock: '2',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        _id: 'inv-2',
        branch_id: branch2Id,
        product_id: 'prod-1' as ProductId,
        stock: '8',
        min_stock: '2',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  },
  {
    _id: 'prod-2' as ProductId,
    id: 'prod-2' as ProductId,
    name: 'Azúcar Morena',
    description: 'Azúcar',
    barcode: '7592222222222',
    price: '2.00',
    category: 'cat-1' as CategoryId,
    unit_type: 'kg',
    user: ownerId,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    __v: 0,
    totalStock: '25',
    branchInventories: [
      {
        _id: 'inv-3',
        branch_id: branch1Id,
        product_id: 'prod-2' as ProductId,
        stock: '25',
        min_stock: '5',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  },
  {
    _id: 'prod-3' as ProductId,
    id: 'prod-3' as ProductId,
    name: 'Aceite Vatel 1L',
    description: 'Aceite vegetal',
    barcode: '7593333333333',
    price: '3.20',
    category: 'cat-1' as CategoryId,
    unit_type: 'litro',
    user: ownerId,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    __v: 0,
    totalStock: '4',
    branchInventories: [
      {
        _id: 'inv-4',
        branch_id: branch1Id,
        product_id: 'prod-3' as ProductId,
        stock: '4',
        min_stock: '1',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  },
];

describe('CreateAdjustmentModal - buscador y selector de productos', () => {
  const mutateMock = vi.fn();
  const onCloseMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(useAuthStore).mockReturnValue({
      activeBranchId: branch1Id,
    } as ReturnType<typeof useAuthStore>);

    vi.mocked(useBranchesQuery).mockReturnValue({
      data: mockBranches,
    } as ReturnType<typeof useBranchesQuery>);

    vi.mocked(useAllProductsForPOS).mockReturnValue({
      data: mockProducts,
      isLoading: false,
    } as ReturnType<typeof useAllProductsForPOS>);

    vi.mocked(useCreateAdjustment).mockReturnValue({
      mutate: mutateMock,
      isPending: false,
    } as unknown as ReturnType<typeof useCreateAdjustment>);
  });

  afterEach(() => {
    cleanup();
  });

  it('mantiene el selector desplegable tradicional cuando no se ha escrito búsqueda', () => {
    render(<CreateAdjustmentModal isOpen={true} onClose={onCloseMock} />);

    const select = screen.getByLabelText('Seleccionar producto') as HTMLSelectElement;
    const options = within(select).getAllByRole('option');

    expect(options).toHaveLength(4);
    expect(screen.getByText(/Harina PAN 1kg \(7591111111111\) - Stock actual: 10/)).toBeTruthy();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('filtra por nombre sin distinguir acentos y permite elegir desde la lista del buscador', () => {
    render(<CreateAdjustmentModal isOpen={true} onClose={onCloseMock} />);

    const searchInput = screen.getByLabelText('Buscar producto por nombre o código de barras');
    fireEvent.change(searchInput, { target: { value: 'azucar' } });

    const listbox = screen.getByRole('listbox', { name: 'Resultados de búsqueda de productos' });
    const listButtons = within(listbox).getAllByRole('button');
    expect(listButtons).toHaveLength(1);
    expect(within(listbox).getByText('Azúcar Morena')).toBeTruthy();

    const select = screen.getByLabelText('Seleccionar producto') as HTMLSelectElement;
    const selectOptions = within(select).getAllByRole('option');
    expect(selectOptions).toHaveLength(2);

    fireEvent.click(listButtons[0]!);

    expect(select.value).toBe('prod-2');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByText('Seleccionado: Azúcar Morena')).toBeTruthy();
  });

  it('permite seleccionar por código de barras exacto presionando Enter sin enviar el formulario', () => {
    render(<CreateAdjustmentModal isOpen={true} onClose={onCloseMock} />);

    const searchInput = screen.getByLabelText('Buscar producto por nombre o código de barras');
    fireEvent.change(searchInput, { target: { value: '7593333333333' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });

    expect(mutateMock).not.toHaveBeenCalled();

    const select = screen.getByLabelText('Seleccionar producto') as HTMLSelectElement;
    expect(select.value).toBe('prod-3');
    expect(screen.getByText('Seleccionado: Aceite Vatel 1L')).toBeTruthy();
  });

  it('envía el ajuste correctamente tras seleccionar el producto desde el buscador', () => {
    render(<CreateAdjustmentModal isOpen={true} onClose={onCloseMock} />);

    const searchInput = screen.getByLabelText('Buscar producto por nombre o código de barras');
    fireEvent.change(searchInput, { target: { value: 'Harina' } });

    const listbox = screen.getByRole('listbox', { name: 'Resultados de búsqueda de productos' });
    fireEvent.click(within(listbox).getByText('Harina PAN 1kg'));

    const qtyInput = screen.getByLabelText(/Variación de Cantidad/);
    fireEvent.change(qtyInput, { target: { value: '5' } });

    const notesInput = screen.getByLabelText('Notas (Opcional)');
    fireEvent.change(notesInput, { target: { value: '  Conteo físico  ' } });

    fireEvent.submit(document.getElementById('adjustment-form')!);

    expect(mutateMock).toHaveBeenCalledWith(
      {
        product_id: 'prod-1',
        branch_id: branch1Id,
        quantity: 5,
        reason: 'CORRECTION',
        notes: 'Conteo físico',
      },
      expect.any(Object),
    );
  });

  it('muestra mensaje vacío y permite limpiar la búsqueda sin coincidencias', () => {
    render(<CreateAdjustmentModal isOpen={true} onClose={onCloseMock} />);

    const searchInput = screen.getByLabelText('Buscar producto por nombre o código de barras') as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: 'inexistente' } });

    expect(screen.getByText('No se encontraron productos para «inexistente».')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Limpiar' }));
    expect(searchInput.value).toBe('');
    expect(screen.queryByText(/No se encontraron productos/)).toBeNull();
  });

  it('abre el escáner junto al buscador y selecciona el producto escaneado', () => {
    render(<CreateAdjustmentModal isOpen={true} onClose={onCloseMock} />);

    fireEvent.click(screen.getByRole('button', { name: 'Escanear código de barras con cámara' }));
    expect(screen.getByTestId('barcode-scanner-mock')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Simular escaneo válido' }));

    expect(screen.queryByTestId('barcode-scanner-mock')).toBeNull();
    const select = screen.getByLabelText('Seleccionar producto') as HTMLSelectElement;
    expect(select.value).toBe('prod-3');
    expect(screen.getByText('Seleccionado: Aceite Vatel 1L')).toBeTruthy();
    expect(toast.success).toHaveBeenCalledWith('Producto encontrado: Aceite Vatel 1L');
  });

  it('muestra aviso si el código escaneado con cámara no coincide con ningún producto', () => {
    render(<CreateAdjustmentModal isOpen={true} onClose={onCloseMock} />);

    fireEvent.click(screen.getByRole('button', { name: 'Escanear código de barras con cámara' }));
    fireEvent.click(screen.getByRole('button', { name: 'Simular escaneo inexistente' }));

    expect(screen.queryByTestId('barcode-scanner-mock')).toBeNull();
    expect(screen.getByText('No se encontraron productos para «0000000000000».')).toBeTruthy();
    expect(toast.error).toHaveBeenCalledWith(
      'No se encontró ningún producto con el código 0000000000000',
    );
  });
});
