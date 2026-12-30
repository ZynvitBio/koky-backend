"use strict";

module.exports = {
  routes: [
    {
      method: "POST",
      path: "/payment-vouchers/parse-bank-support",
      handler: "payment-voucher.parseBankSupport",
      config: {
        auth: false,
        policies: [],
        middlewares: [],
      },
    },
    {
      method: "POST",
      path: "/payment-vouchers/parse-invoices",
      handler: "payment-voucher.parseInvoices",
      config: {
        auth: false,
        policies: [],
        middlewares: [],
      },
    },
    {
      method: "POST",
      path: "/payment-vouchers/generate",
      handler: "payment-voucher.generate",
      config: {
        auth: false,
        policies: [],
        middlewares: [],
      },
    },
    {
      method: "GET",
      path: "/payment-vouchers/history",
      handler: "payment-voucher.history",
      config: {
        auth: false,
        policies: [],
        middlewares: [],
      },
    },
    {
      method: "GET",
      path: "/payment-vouchers/:id/download",
      handler: "payment-voucher.download",
      config: {
        auth: false,
        policies: [],
        middlewares: [],
      },
    },
    {
      method: "DELETE",
      path: "/payment-vouchers/:id/remove",
      handler: "payment-voucher.remove",
      config: {
        auth: false,
        policies: [],
        middlewares: [],
      },
    },
  ],
};
