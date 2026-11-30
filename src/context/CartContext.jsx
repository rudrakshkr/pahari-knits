import { createContext, useContext, useState } from 'react'
import { getCartTotal, formatINR } from '../data/products'

function getMaxQuantity(product) {
  return product.maxQuantity ?? Infinity
}

const CartContext = createContext(undefined)

export function CartProvider({ children }) {
  const [items, setItems] = useState([])

  const addToCart = (product) => {
    let didAdd = false

    setItems(prev => {
      const existing = prev.find(item => item.product.id === product.id)
      const currentQty = existing ? existing.quantity : 0
      const maxAllowed = getMaxQuantity(product)

      if (currentQty >= maxAllowed) {
        return prev
      }

      didAdd = true

      if (existing) {
        return prev.map(item =>
          item.product.id === product.id
            ? { ...item, quantity: item.quantity + 1 }
            : item
        )
      }

      return [...prev, { product, quantity: 1 }]
    })

    return didAdd
  }

  const removeFromCart = (id) => {
    setItems(prev => prev.filter(item => item.product.id !== id))
  }

  const updateQuantity = (id, qty) => {
    setItems(prev => {
      const existing = prev.find(item => item.product.id === id)

      if (!existing) {
        return prev
      }

      const maxAllowed = getMaxQuantity(existing.product)

      if (qty <= 0) {
        return prev.filter(item => item.product.id !== id)
      }

      const safeQty = Math.min(qty, maxAllowed)

      return prev.map(item =>
        item.product.id === id
          ? { ...item, quantity: safeQty }
          : item
      )
    })
  }

  const clearCart = () => {
    setItems([])
  }

  const totalItems = items.reduce(
    (total, item) => total + item.quantity,
    0
  )

  const totalAmount = getCartTotal(items)

  return (
    <CartContext.Provider
      value={{
        items,
        addToCart,
        removeFromCart,
        updateQuantity,
        clearCart,
        totalItems,
        totalAmount,
        formattedTotal: formatINR(totalAmount),
      }}
    >
      {children}
    </CartContext.Provider>
  )
}

export function useCart() {
  const ctx = useContext(CartContext)

  if (!ctx) {
    throw new Error('useCart must be used inside CartProvider')
  }

  return ctx
}