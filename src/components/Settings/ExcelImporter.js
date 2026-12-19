import React, { useState, useRef, useEffect } from 'react';
import Papa from 'papaparse';
import { doc, writeBatch, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db } from '../../firebase';
import { useData } from '../../context/DataProvider.jsx';

const BATCH_CHUNK_SIZE = 400;

function ExcelImporter({ onImportComplete }) {
  const { inventories, isOnline } = useData();
  const [products, setProducts] = useState([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState('');
  const [fileName, setFileName] = useState('');
  const [targetInventoryId, setTargetInventoryId] = useState('');
  const fileInputRef = useRef(null);

  useEffect(() => {
    if (!targetInventoryId && Array.isArray(inventories) && inventories.length > 0) {
      const localInv =
        inventories.find((inv) => String(inv.id).toLowerCase() === 'local') ||
        inventories.find((inv) => String(inv.name || '').toLowerCase() === 'local') ||
        inventories[0];
      setTargetInventoryId(localInv.id);
    }
  }, [inventories, targetInventoryId]);

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setFileName(file.name);
    setError('');
    setProducts([]);

    Papa.parse(file, {
      complete: (result) => {
        const parsedProducts = (result.data || [])
          .map((row) => ({
            name: String(row[2] || '').trim(),
            quantity: parseInt(row[3], 10),
            cost: parseFloat(String(row[4] || '').replace(',', '.')),
            price: parseFloat(String(row[5] || '').replace(',', '.')),
            minQuantity: parseInt(row[6], 10),
          }))
          .filter((p) => p.name && Number.isFinite(p.quantity) && Number.isFinite(p.price) && p.price >= 0);

        if (parsedProducts.length === 0) {
          setError('No se encontraron productos válidos. Verifica las columnas C (nombre), D (cantidad) y F (precio).');
        }
        setProducts(parsedProducts);
      },
      error: (err) => {
        setError(`Error al leer el archivo: ${err.message}`);
      },
    });
  };

  const handleClearFile = () => {
    setProducts([]);
    setFileName('');
    setError('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleConfirmImport = async () => {
    if (products.length === 0 || isProcessing) {
      setError('No hay productos para importar.');
      return;
    }
    if (!isOnline) {
      setError('Sin conexión: necesitas internet para importar productos.');
      return;
    }

    const chosenInv = inventories.find((inv) => inv.id === targetInventoryId);
    const invId = chosenInv?.id || 'local';
    const invName = chosenInv?.name || 'Local';

    setIsProcessing(true);
    setError('');
    const statsRef = doc(db, 'stats', 'productCounter');
    const inventoryRef = doc(db, 'inventories', invId);

    try {
      // 1. Reservar rango de IDs en una transacción
      const newStartingId = await runTransaction(db, async (transaction) => {
        const statsDoc = await transaction.get(statsRef);
        const currentProductNumber = Number(statsDoc.data()?.productNumber) || 0;
        const newProductNumber = currentProductNumber + products.length;
        if (statsDoc.exists()) {
          transaction.update(statsRef, { productNumber: newProductNumber });
        } else {
          transaction.set(statsRef, { productNumber: newProductNumber });
        }
        return currentProductNumber + 1;
      });

      // 2. Escribir en lotes seguros (< 500 operaciones por batch)
      for (let start = 0; start < products.length; start += BATCH_CHUNK_SIZE) {
        const slice = products.slice(start, start + BATCH_CHUNK_SIZE);
        const batch = writeBatch(db);
        const inventoryUpdates = {};

        slice.forEach((product, idx) => {
          const newProductId = newStartingId + start + idx;
          const productRef = doc(db, 'products', String(newProductId));
          batch.set(productRef, {
            id: newProductId,
            name: product.name,
            price: product.price,
            cost: Number.isFinite(product.cost) ? product.cost : 0,
            minQuantity: Number.isFinite(product.minQuantity) ? product.minQuantity : 0,
            brandId: null,
          });
          inventoryUpdates[String(newProductId)] = { quantity: Math.max(0, product.quantity) };
        });

        batch.set(
          inventoryRef,
          { name: invName, products: inventoryUpdates, updatedAt: serverTimestamp() },
          { merge: true }
        );
        await batch.commit();
      }

      const importedCount = products.length;
      handleClearFile();
      if (onImportComplete) onImportComplete(importedCount, invName);
    } catch (err) {
      console.error('Error en la carga masiva:', err);
      setError(`Ocurrió un error durante la importación: ${err.message}`);
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <div className="settings-card">
      <div className="settings-card-head">
        <div>
          <h3>Importar Productos desde CSV</h3>
          <p>
            Columnas esperadas: <strong>C</strong> Nombre · <strong>D</strong> Cantidad · <strong>E</strong> Costo · <strong>F</strong> Precio · <strong>G</strong> Mínimo.
          </p>
        </div>
      </div>

      <div className="importer-controls-grid">
        {inventories.length > 0 && (
          <label className="settings-field">
            <span>Inventario destino</span>
            <select
              value={targetInventoryId}
              onChange={(e) => setTargetInventoryId(e.target.value)}
              disabled={isProcessing}
            >
              {inventories.map((inv) => (
                <option key={inv.id} value={inv.id}>
                  {inv.name || inv.id}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="settings-field">
          <span>Archivo .CSV</span>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv"
            onChange={handleFileChange}
            disabled={isProcessing}
            className="importer-file-input"
          />
        </label>
      </div>

      {fileName && (
        <div className="importer-file-pill">
          <span>Archivo: <strong>{fileName}</strong> ({products.length} válidos)</span>
          <button type="button" className="importer-clear-btn" onClick={handleClearFile} disabled={isProcessing}>
            Quitar
          </button>
        </div>
      )}

      {products.length > 0 && (
        <>
          <div className="importer-table-wrap">
            <table className="importer-table">
              <thead>
                <tr>
                  <th>Nombre</th>
                  <th>Cant.</th>
                  <th>Precio ($)</th>
                </tr>
              </thead>
              <tbody>
                {products.slice(0, 100).map((p, i) => (
                  <tr key={i}>
                    <td>{p.name}</td>
                    <td>{p.quantity}</td>
                    <td>${p.price.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {products.length > 100 && (
              <small className="importer-more-note">
                Mostrando los primeros 100 de {products.length} productos…
              </small>
            )}
          </div>

          <div className="settings-card-footer">
            <button
              type="button"
              className="settings-primary-btn"
              onClick={handleConfirmImport}
              disabled={isProcessing}
              aria-busy={isProcessing}
            >
              {isProcessing ? 'Importando…' : `Confirmar importación (${products.length})`}
            </button>
          </div>
        </>
      )}

      {error && <div className="settings-inline-error">{error}</div>}
    </div>
  );
}

export default ExcelImporter;
