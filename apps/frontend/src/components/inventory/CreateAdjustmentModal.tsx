import { useEffect, useMemo, useRef, useState } from 'react';
import { X, Save, AlertCircle, Search, Check, Camera } from 'lucide-react';
import Button from '../atoms/Button';
import InputText from '../atoms/InputText';
import TextArea from '../atoms/TextArea';
import BarcodeScanner from '../BarcodeScanner';
import { useCreateAdjustment } from '../../hooks/queries/useAdjustmentQueries';
import { useAllProductsForPOS } from '../../hooks/queries/useProductQueries';
import { useBranchesQuery } from '../../hooks/queries/useBranchQueries';
import { useAuthStore } from '../../store/authStore';
import toast from 'react-hot-toast';
import type { Product } from '@inventory/shared';

type AdjustmentReasonOption =
  | 'INITIAL_INVENTORY'
  | 'CORRECTION'
  | 'LOSS'
  | 'DAMAGE'
  | 'EXPIRED';

interface Props {
  isOpen: boolean;
  onClose: () => void;
}

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

function getProductStockLabel(
  product: Product,
  targetBranchId: string | null,
): string {
  if (
    targetBranchId &&
    Array.isArray(product.branchInventories) &&
    product.branchInventories.length > 0
  ) {
    const branchInventory = product.branchInventories.find(
      (inventory) => String(inventory.branch_id) === String(targetBranchId),
    );
    return branchInventory ? String(branchInventory.stock ?? '0') : '0';
  }

  const legacyProduct = product as Product & {
    stock?: unknown;
    quantity?: unknown;
  };
  return String(
    legacyProduct.stock ?? legacyProduct.quantity ?? product.totalStock ?? 0,
  );
}

const CreateAdjustmentModal = ({ isOpen, onClose }: Props) => {
  const { activeBranchId } = useAuthStore();
  const { data: branches = [] } = useBranchesQuery();
  const { data: products = [], isLoading: isLoadingProducts } = useAllProductsForPOS();
  const { mutate: createAdjustment, isPending } = useCreateAdjustment();

  const [branchId, setBranchId] = useState(activeBranchId || '');
  const [productId, setProductId] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [isSearchListOpen, setIsSearchListOpen] = useState(false);
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [quantity, setQuantity] = useState('');
  const [reason, setReason] = useState<AdjustmentReasonOption>('CORRECTION');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');

  const searchContainerRef = useRef<HTMLDivElement>(null);

  const resolvedBranchId = useMemo(
    () =>
      branchId ||
      activeBranchId ||
      (branches.length === 1 ? (branches[0]?._id ?? null) : null),
    [branchId, activeBranchId, branches],
  );

  const normalizedSearch = useMemo(
    () => normalizeSearchText(searchTerm),
    [searchTerm],
  );

  const filteredProducts = useMemo(() => {
    if (!normalizedSearch) {
      return products;
    }

    return products.filter((product) => {
      const normalizedName = normalizeSearchText(product.name);
      const normalizedBarcode = normalizeSearchText(product.barcode ?? '');
      return (
        normalizedName.includes(normalizedSearch) ||
        normalizedBarcode.includes(normalizedSearch)
      );
    });
  }, [products, normalizedSearch]);

  const selectedProduct = useMemo(
    () => products.find((product) => product._id === productId) ?? null,
    [products, productId],
  );

  const selectProducts = useMemo(() => {
    if (
      selectedProduct &&
      !filteredProducts.some((product) => product._id === selectedProduct._id)
    ) {
      return [selectedProduct, ...filteredProducts];
    }
    return filteredProducts;
  }, [filteredProducts, selectedProduct]);

  useEffect(() => {
    if (!isSearchListOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      if (
        searchContainerRef.current &&
        !searchContainerRef.current.contains(event.target as Node)
      ) {
        setIsSearchListOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isSearchListOpen]);

  if (!isOpen) return null;

  const handleSelectProduct = (product: Product) => {
    setProductId(product._id);
    setIsSearchListOpen(false);
    setError('');
  };

  const handleClearSearch = () => {
    setSearchTerm('');
    setIsSearchListOpen(false);
  };

  const findExactBarcodeMatch = (normalizedCode: string): Product | undefined =>
    products.find(
      (product) => normalizeSearchText(product.barcode ?? '') === normalizedCode,
    );

  const handleBarcodeScan = (code: string) => {
    const trimmedCode = code.trim();
    const normalizedCode = normalizeSearchText(trimmedCode);
    setIsScannerOpen(false);

    if (!normalizedCode) return;

    setSearchTerm(trimmedCode);

    const matchedProduct = findExactBarcodeMatch(normalizedCode);
    if (matchedProduct) {
      handleSelectProduct(matchedProduct);
      toast.success(`Producto encontrado: ${matchedProduct.name}`);
      return;
    }

    setIsSearchListOpen(true);
    toast.error(`No se encontró ningún producto con el código ${trimmedCode}`);
  };

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      setIsSearchListOpen(false);
      return;
    }

    if (event.key !== 'Enter') return;

    // Evita enviar el formulario completo al confirmar búsqueda o escanear código
    event.preventDefault();

    if (!normalizedSearch) return;

    const exactBarcodeMatch = findExactBarcodeMatch(normalizedSearch);

    if (exactBarcodeMatch) {
      handleSelectProduct(exactBarcodeMatch);
      return;
    }

    if (filteredProducts.length === 1 && filteredProducts[0]) {
      handleSelectProduct(filteredProducts[0]);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!productId) {
      setError('Debes seleccionar un producto.');
      return;
    }

    const qty = Number(quantity);
    if (!quantity || isNaN(qty) || qty === 0) {
      setError('La cantidad no puede ser 0.');
      return;
    }

    createAdjustment(
      {
        product_id: productId,
        ...(branchId ? { branch_id: branchId } : {}),
        quantity: qty,
        reason,
        notes: notes.trim(),
      },
      {
        onSuccess: () => {
          toast.success('Ajuste registrado exitosamente');
          onClose();
        },
        onError: (err: unknown) => {
          const apiMessage = (
            err as { response?: { data?: { message?: string } } }
          )?.response?.data?.message;
          setError(apiMessage || 'Error al crear el ajuste');
        },
      }
    );
  };

  return (
    <>
      <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
        <section
        className="w-full max-w-lg bg-[#1a1a24] rounded-2xl border border-white/10 shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
      >
        {/* Header */}
        <header className="flex items-center justify-between p-6 border-b border-white/10">
          <h2 id="modal-title" className="text-xl font-bold text-white">Nuevo Ajuste de Inventario</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar modal"
            className="p-2 text-gray-400 hover:text-white hover:bg-white/10 rounded-xl transition-colors"
          >
            <X size={20} />
          </button>
        </header>

        {/* Form Body */}
        <div className="p-6 overflow-y-auto flex-1 custom-scrollbar">
          {error && (
            <div role="alert" className="mb-6 p-4 bg-red-500/10 border border-red-500/20 rounded-xl flex items-start gap-3">
              <AlertCircle className="text-red-400 shrink-0 mt-0.5" size={18} aria-hidden="true" />
              <p className="text-sm text-red-300">{error}</p>
            </div>
          )}

          <form id="adjustment-form" onSubmit={handleSubmit} className="space-y-5">
            {/* Sucursal (opcional si hay múltiples sucursales) */}
            {branches.length > 1 && (
              <div>
                <label htmlFor="adjustment-branch" className="block text-sm font-medium text-gray-300 mb-1.5">
                  Sucursal <span className="text-gray-400 text-xs">(Opcional)</span>
                </label>
                <select
                  id="adjustment-branch"
                  value={branchId}
                  onChange={(e) => setBranchId(e.target.value)}
                  className="w-full bg-black/20 border border-white/10 rounded-xl px-4 py-2.5 text-white focus:outline-none focus:ring-2 focus:ring-orange-500/50"
                >
                  <option value="">Sucursal predeterminada</option>
                  {branches.map((b) => (
                    <option key={b._id} value={b._id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Producto: Buscador + Selector tradicional */}
            <div ref={searchContainerRef} className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="adjustment-product-search" className="block text-sm font-medium text-gray-300">
                  Producto <span className="text-red-400">*</span>
                </label>
                {normalizedSearch && (
                  <span className="text-xs text-gray-400">
                    {filteredProducts.length}{' '}
                    {filteredProducts.length === 1 ? 'coincidencia' : 'coincidencias'}
                  </span>
                )}
              </div>

              {/* Buscador por nombre o código de barras + escáner */}
              <div>
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search
                      size={16}
                      className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none"
                      aria-hidden="true"
                    />
                    <input
                      id="adjustment-product-search"
                      type="search"
                      value={searchTerm}
                      onChange={(e) => {
                        const nextTerm = e.target.value;
                        setSearchTerm(nextTerm);
                        setIsSearchListOpen(nextTerm.trim().length > 0);
                      }}
                      onFocus={() => {
                        if (searchTerm.trim().length > 0) {
                          setIsSearchListOpen(true);
                        }
                      }}
                      onKeyDown={handleSearchKeyDown}
                      placeholder="Buscar por nombre o código de barras..."
                      aria-label="Buscar producto por nombre o código de barras"
                      aria-expanded={isSearchListOpen && normalizedSearch.length > 0}
                      aria-controls="adjustment-product-results"
                      disabled={isLoadingProducts}
                      autoComplete="off"
                      className="w-full bg-black/30 border border-white/10 rounded-xl pl-10 pr-9 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-orange-500/50 focus:border-orange-500 transition disabled:opacity-50"
                    />
                    {searchTerm && (
                      <button
                        type="button"
                        onClick={handleClearSearch}
                        aria-label="Limpiar búsqueda de producto"
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-white transition"
                      >
                        <X size={15} />
                      </button>
                    )}
                  </div>

                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setIsScannerOpen(true)}
                    disabled={isLoadingProducts}
                    aria-label="Escanear código de barras con cámara"
                    title="Escanear código de barras"
                    className="h-[42px] w-[42px] !p-0 shrink-0 flex items-center justify-center bg-black/30 border-white/10 hover:bg-orange-500/20 hover:border-orange-500/40 rounded-xl transition group"
                  >
                    <Camera
                      className="w-5 h-5 text-orange-500 group-hover:scale-110 transition-transform"
                      aria-hidden="true"
                    />
                  </Button>
                </div>

                {/* Resultados rápidos del buscador */}
                {isSearchListOpen && normalizedSearch.length > 0 && (
                  <div
                    id="adjustment-product-results"
                    className="mt-2 rounded-xl border border-white/10 bg-[#12121a] shadow-xl max-h-48 overflow-y-auto divide-y divide-white/5"
                  >
                    {filteredProducts.length === 0 ? (
                      <div className="px-4 py-3 text-sm text-gray-400 flex items-center justify-between gap-2">
                        <span>No se encontraron productos para «{searchTerm.trim()}».</span>
                        <button
                          type="button"
                          onClick={handleClearSearch}
                          className="text-xs text-orange-400 hover:text-orange-300 shrink-0"
                        >
                          Limpiar
                        </button>
                      </div>
                    ) : (
                      <ul role="listbox" aria-label="Resultados de búsqueda de productos">
                        {filteredProducts.slice(0, 50).map((product) => {
                          const isSelected = product._id === productId;
                          const stockLabel = getProductStockLabel(product, resolvedBranchId);

                          return (
                            <li
                              key={product._id}
                              role="option"
                              aria-selected={isSelected}
                            >
                              <button
                                type="button"
                                onClick={() => handleSelectProduct(product)}
                                className={`w-full px-4 py-2.5 text-left flex items-center justify-between gap-3 transition ${
                                  isSelected
                                    ? 'bg-orange-500/15 text-white'
                                    : 'text-gray-200 hover:bg-white/5'
                                }`}
                              >
                                <div className="min-w-0">
                                  <p className="text-sm font-medium truncate">{product.name}</p>
                                  <p className="text-xs text-gray-400 truncate">
                                    {product.barcode ? `Código: ${product.barcode} · ` : ''}
                                    Stock: {stockLabel} ({product.unit_type})
                                  </p>
                                </div>
                                {isSelected && (
                                  <Check size={16} className="text-orange-400 shrink-0" aria-hidden="true" />
                                )}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                )}
              </div>

              {/* Selector desplegable (sincronizado con el buscador) */}
              <select
                id="adjustment-product-select"
                aria-label="Seleccionar producto"
                value={productId}
                onChange={(e) => {
                  setProductId(e.target.value);
                  setIsSearchListOpen(false);
                  setError('');
                }}
                className="w-full bg-black/20 border border-white/10 rounded-xl px-4 py-2.5 text-white focus:outline-none focus:ring-2 focus:ring-orange-500/50"
                required
                disabled={isLoadingProducts}
              >
                <option value="">
                  {isLoadingProducts
                    ? 'Cargando productos...'
                    : normalizedSearch
                      ? filteredProducts.length > 0
                        ? `Selecciona un producto (${filteredProducts.length} encontrados)...`
                        : 'Sin coincidencias para la búsqueda'
                      : 'Selecciona un producto...'}
                </option>
                {selectProducts.map((p: Product) => (
                  <option key={p._id} value={p._id} className="bg-[#1a1a24] text-white">
                    {p.name} {p.barcode ? `(${p.barcode})` : ''} - Stock actual: {getProductStockLabel(p, resolvedBranchId)}
                  </option>
                ))}
              </select>

              {/* Resumen del producto seleccionado */}
              {selectedProduct && (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-orange-500/30 bg-orange-500/10 px-3.5 py-2 text-xs">
                  <div className="min-w-0">
                    <p className="font-medium text-white truncate">
                      Seleccionado: {selectedProduct.name}
                    </p>
                    <p className="text-orange-200/80">
                      {selectedProduct.barcode ? `Código: ${selectedProduct.barcode} · ` : ''}
                      Stock actual: {getProductStockLabel(selectedProduct, resolvedBranchId)} ({selectedProduct.unit_type})
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setProductId('')}
                    aria-label="Quitar producto seleccionado"
                    className="text-gray-300 hover:text-white shrink-0 p-1 rounded-lg hover:bg-white/10 transition"
                  >
                    <X size={14} />
                  </button>
                </div>
              )}
            </div>

            {/* Motivo */}
            <div>
              <label htmlFor="adjustment-reason" className="block text-sm font-medium text-gray-300 mb-1.5">
                Motivo del Ajuste <span className="text-red-400">*</span>
              </label>
              <select
                id="adjustment-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value as AdjustmentReasonOption)}
                className="w-full bg-black/20 border border-white/10 rounded-xl px-4 py-2.5 text-white focus:outline-none focus:ring-2 focus:ring-orange-500/50"
                required
              >
                <option value="INITIAL_INVENTORY">Inventario Inicial</option>
                <option value="CORRECTION">Corrección</option>
                <option value="LOSS">Pérdida</option>
                <option value="DAMAGE">Dañado</option>
                <option value="EXPIRED">Caducado</option>
              </select>
            </div>

            {/* Cantidad */}
            <div>
              <label htmlFor="adjustment-quantity" className="block text-sm font-medium text-gray-300 mb-1.5">
                Variación de Cantidad (+/-) <span className="text-red-400">*</span>
              </label>
              <InputText
                id="adjustment-quantity"
                type="number"
                placeholder="Ej: 5 (suma) o -3 (resta)"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                required
                className="w-full"
              />
              <p className="mt-1 text-xs text-gray-500">Usa números negativos para restar stock.</p>
            </div>

            {/* Notas */}
            <div>
              <label htmlFor="adjustment-notes" className="block text-sm font-medium text-gray-300 mb-1.5">
                Notas (Opcional)
              </label>
              <TextArea
                id="adjustment-notes"
                placeholder="Detalles adicionales del ajuste..."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={3}
                className="w-full"
              />
            </div>
          </form>
        </div>

        {/* Footer */}
        <footer className="p-6 border-t border-white/10 bg-black/20 flex items-center justify-end gap-3 rounded-b-2xl">
          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            disabled={isPending}
            className="text-gray-400 hover:text-white"
          >
            Cancelar
          </Button>
          <Button
            type="submit"
            form="adjustment-form"
            disabled={isPending}
            isLoading={isPending}
            className="bg-orange-500 hover:bg-orange-600 text-white min-w-[120px]"
          >
            <Save size={18} className="mr-2" />
            Guardar
          </Button>
        </footer>
        </section>
      </div>

      <BarcodeScanner
        isOpen={isScannerOpen}
        onClose={() => setIsScannerOpen(false)}
        onScan={handleBarcodeScan}
      />
    </>
  );
};

export default CreateAdjustmentModal;
