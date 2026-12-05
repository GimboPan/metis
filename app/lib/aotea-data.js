export default {
  "SIM_START": "2026-06-12",
  "CustomersV3": [
    {
      "CustomerAccount": "CUST-001",
      "OrganizationName": "Auckland Site Services",
      "NameCN": "奥克兰工地服务",
      "City": "Auckland",
      "PaymentTerms": "Net45_AfterReceipt",
      "SalesCurrencyCode": "NZD"
    },
    {
      "CustomerAccount": "CUST-002",
      "OrganizationName": "Wellington Joinery Works",
      "NameCN": "惠灵顿木作工坊",
      "City": "Wellington",
      "PaymentTerms": "Net45_AfterReceipt",
      "SalesCurrencyCode": "NZD"
    },
    {
      "CustomerAccount": "CUST-003",
      "OrganizationName": "Christchurch Civil Contractors",
      "NameCN": "基督城土木承包",
      "City": "Christchurch",
      "PaymentTerms": "Net45_AfterReceipt",
      "SalesCurrencyCode": "NZD"
    }
  ],
  "VendorsV2": [
    {
      "VendorAccount": "VEND-US01",
      "VendorName": "Brightwater Bonding Inc",
      "Country": "US",
      "CurrencyCode": "USD",
      "PaymentTermsDays": 30,
      "LeadMonthsAir": 2,
      "LeadMonthsSea": 2.5
    },
    {
      "VendorAccount": "VEND-UK01",
      "VendorName": "Saxondale Sealants Ltd",
      "Country": "UK",
      "CurrencyCode": "GBP",
      "PaymentTermsDays": 60,
      "LeadMonthsAir": 1.5,
      "LeadMonthsSea": 2.5
    },
    {
      "VendorAccount": "VEND-KR01",
      "VendorName": "Helix Anchoring Co",
      "Country": "IL",
      "CurrencyCode": "USD",
      "PaymentTermsDays": 30,
      "LeadMonthsAir": 1.5,
      "LeadMonthsSea": null
    }
  ],
  "ReleasedProductsV2": [
    {
      "ItemNumber": "BW-TD100",
      "ProductName": "Automatic tint dispenser",
      "NameCN": "自动调色机",
      "PrimaryVendor": "VEND-US01",
      "CoverageGroup": "BTO",
      "PurchCurrency": "USD",
      "PurchPrice": 2800,
      "MOQ": 1,
      "SalesPriceNZD": 8500,
      "AvgMonthlyDemand": 2,
      "LeadMonths": 2
    },
    {
      "ItemNumber": "BW-EP40",
      "ProductName": "Structural epoxy cartridge 400mL",
      "NameCN": "结构环氧胶 400mL",
      "PrimaryVendor": "VEND-US01",
      "CoverageGroup": "FCST",
      "PurchCurrency": "USD",
      "PurchPrice": 6.5,
      "MOQ": 1000,
      "SalesPriceNZD": 18.9,
      "AvgMonthlyDemand": 3449,
      "LeadMonths": 2.5
    },
    {
      "ItemNumber": "BW-PR25",
      "ProductName": "Bonding primer 250mL",
      "NameCN": "粘接底漆 250mL",
      "PrimaryVendor": "VEND-US01",
      "CoverageGroup": "FCST",
      "PurchCurrency": "USD",
      "PurchPrice": 2.1,
      "MOQ": 1000,
      "SalesPriceNZD": 6.5,
      "AvgMonthlyDemand": 2495,
      "LeadMonths": 2.5
    },
    {
      "ItemNumber": "SX-SL30",
      "ProductName": "Silicone sealant 300mL",
      "NameCN": "硅酮密封胶 300mL",
      "PrimaryVendor": "VEND-UK01",
      "CoverageGroup": "FCST",
      "PurchCurrency": "GBP",
      "PurchPrice": 1.8,
      "MOQ": 2000,
      "SalesPriceNZD": 7.2,
      "AvgMonthlyDemand": 4070,
      "LeadMonths": 2.5
    },
    {
      "ItemNumber": "SX-HP29",
      "ProductName": "Hybrid polymer sealant 290mL",
      "NameCN": "MS 密封胶 290mL",
      "PrimaryVendor": "VEND-UK01",
      "CoverageGroup": "FCST",
      "PurchCurrency": "GBP",
      "PurchPrice": 3.2,
      "MOQ": 1000,
      "SalesPriceNZD": 11.5,
      "AvgMonthlyDemand": 1479,
      "LeadMonths": 2.5
    },
    {
      "ItemNumber": "SX-FR20",
      "ProductName": "Fire-rated sealant kit",
      "NameCN": "防火密封胶套装",
      "PrimaryVendor": "VEND-UK01",
      "CoverageGroup": "MM",
      "PurchCurrency": "GBP",
      "PurchPrice": 28,
      "MOQ": 50,
      "SalesPriceNZD": 95,
      "AvgMonthlyDemand": 201,
      "LeadMonths": 1.5,
      "Min": 300,
      "Max": 510
    },
    {
      "ItemNumber": "HX-CA16",
      "ProductName": "Chemical anchor capsule M16",
      "NameCN": "化学锚栓胶囊 M16",
      "PrimaryVendor": "VEND-KR01",
      "CoverageGroup": "FCST",
      "PurchCurrency": "USD",
      "PurchPrice": 11,
      "MOQ": 500,
      "SalesPriceNZD": 32,
      "AvgMonthlyDemand": 1013,
      "LeadMonths": 1.5
    },
    {
      "ItemNumber": "HX-IR41",
      "ProductName": "Injection anchor resin 410mL",
      "NameCN": "注射式锚固胶 410mL",
      "PrimaryVendor": "VEND-KR01",
      "CoverageGroup": "MM",
      "PurchCurrency": "USD",
      "PurchPrice": 24,
      "MOQ": 200,
      "SalesPriceNZD": 68,
      "AvgMonthlyDemand": 394,
      "LeadMonths": 1.5,
      "Min": 590,
      "Max": 1180
    },
    {
      "ItemNumber": "HX-GK08",
      "ProductName": "Anchor installation kit",
      "NameCN": "锚栓安装套件",
      "PrimaryVendor": "VEND-KR01",
      "CoverageGroup": "MM",
      "PurchCurrency": "USD",
      "PurchPrice": 38,
      "MOQ": 100,
      "SalesPriceNZD": 105,
      "AvgMonthlyDemand": 289,
      "LeadMonths": 1.5,
      "Min": 420,
      "Max": 820
    }
  ],
  "SalesPriceAgreements": [
    {
      "ItemNumber": "BW-TD100",
      "Price": 8500
    },
    {
      "ItemNumber": "BW-EP40",
      "Price": 18.9
    },
    {
      "ItemNumber": "BW-PR25",
      "Price": 6.5
    },
    {
      "ItemNumber": "SX-SL30",
      "Price": 7.2
    },
    {
      "ItemNumber": "SX-HP29",
      "Price": 11.5
    },
    {
      "ItemNumber": "SX-FR20",
      "Price": 95
    },
    {
      "ItemNumber": "HX-CA16",
      "Price": 32
    },
    {
      "ItemNumber": "HX-IR41",
      "Price": 68
    },
    {
      "ItemNumber": "HX-GK08",
      "Price": 105
    }
  ],
  "InventoryBatches": [
    {
      "ItemNumber": "BW-TD100",
      "BatchNumber": "SN-77012",
      "ExpiryDate": null,
      "PhysicalQty": 1,
      "Reserved": 1,
      "Note": "库存样机,不可销售"
    },
    {
      "ItemNumber": "BW-EP40",
      "BatchNumber": "L24118",
      "ExpiryDate": "2027-08-31",
      "PhysicalQty": 5200,
      "Reserved": 0
    },
    {
      "ItemNumber": "BW-EP40",
      "BatchNumber": "L24139",
      "ExpiryDate": "2027-11-30",
      "PhysicalQty": 3000,
      "Reserved": 0
    },
    {
      "ItemNumber": "BW-PR25",
      "BatchNumber": "L23901",
      "ExpiryDate": "2026-08-31",
      "PhysicalQty": 3000,
      "Reserved": 0,
      "Note": "短效期,FEFO 优先发货"
    },
    {
      "ItemNumber": "BW-PR25",
      "BatchNumber": "L24005",
      "ExpiryDate": "2026-12-31",
      "PhysicalQty": 6500,
      "Reserved": 0
    },
    {
      "ItemNumber": "BW-PR25",
      "BatchNumber": "L24102",
      "ExpiryDate": "2027-03-31",
      "PhysicalQty": 5000,
      "Reserved": 0
    },
    {
      "ItemNumber": "SX-SL30",
      "BatchNumber": "B5521",
      "ExpiryDate": "2027-02-28",
      "PhysicalQty": 4000,
      "Reserved": 0
    },
    {
      "ItemNumber": "SX-SL30",
      "BatchNumber": "B5544",
      "ExpiryDate": "2027-06-30",
      "PhysicalQty": 5000,
      "Reserved": 0
    },
    {
      "ItemNumber": "SX-HP29",
      "BatchNumber": "B5490",
      "ExpiryDate": "2026-11-30",
      "PhysicalQty": 2100,
      "Reserved": 0
    },
    {
      "ItemNumber": "SX-FR20",
      "BatchNumber": "B5470",
      "ExpiryDate": "2027-01-31",
      "PhysicalQty": 160,
      "Reserved": 100,
      "Note": "100 件已被客户承诺占用 → ATP 60"
    },
    {
      "ItemNumber": "HX-CA16",
      "BatchNumber": "H8810",
      "ExpiryDate": "2027-04-30",
      "PhysicalQty": 2100,
      "Reserved": 0
    },
    {
      "ItemNumber": "HX-IR41",
      "BatchNumber": "H8795",
      "ExpiryDate": "2026-08-31",
      "PhysicalQty": 150,
      "Reserved": 0,
      "Note": "短效期,FEFO 优先"
    },
    {
      "ItemNumber": "HX-IR41",
      "BatchNumber": "H8841",
      "ExpiryDate": "2027-02-28",
      "PhysicalQty": 550,
      "Reserved": 0
    },
    {
      "ItemNumber": "HX-GK08",
      "BatchNumber": "H8760",
      "ExpiryDate": "2026-09-30",
      "PhysicalQty": 180,
      "Reserved": 0
    },
    {
      "ItemNumber": "HX-GK08",
      "BatchNumber": "H8802",
      "ExpiryDate": "2027-01-31",
      "PhysicalQty": 240,
      "Reserved": 0
    }
  ],
  "SalesOrderHeadersV2": [
    {
      "SalesOrderNumber": "SO-10228",
      "OrderingCustomerAccountNumber": "CUST-002",
      "RequestedShippingDate": "2026-07-20",
      "SalesOrderStatus": "Backorder",
      "Note": "BTO 在途:2 台调色机挂 PO-26043,承诺客户 07-20 安装",
      "Lines": [
        {
          "ItemNumber": "BW-TD100",
          "OrderedSalesQuantity": 2,
          "SalesPrice": 8500,
          "LinkedPO": "PO-26043"
        }
      ]
    }
  ],
  "PurchaseOrderHeadersV2": [
    {
      "PurchaseOrderNumber": "PO-26041",
      "OrderVendorAccountNumber": "VEND-US01",
      "Status": "Confirmed",
      "SentDate": "2026-04-25",
      "ConfirmedDate": "2026-04-28",
      "Mode": "Sea",
      "Lines": [
        {
          "ItemNumber": "BW-EP40",
          "OrderedPurchaseQuantity": 7000,
          "PurchasePrice": 6.5,
          "ConfirmedDeliveryDate": "2026-07-04"
        }
      ]
    },
    {
      "PurchaseOrderNumber": "PO-26043",
      "OrderVendorAccountNumber": "VEND-US01",
      "Status": "Confirmed",
      "SentDate": "2026-05-18",
      "ConfirmedDate": "2026-05-20",
      "Mode": "Air",
      "LinkedSO": "SO-10228",
      "Note": "BTO:惠灵顿客户订单 2 台",
      "Lines": [
        {
          "ItemNumber": "BW-TD100",
          "OrderedPurchaseQuantity": 2,
          "PurchasePrice": 2800,
          "ConfirmedDeliveryDate": "2026-07-15"
        }
      ]
    },
    {
      "PurchaseOrderNumber": "PO-26044",
      "OrderVendorAccountNumber": "VEND-UK01",
      "Status": "Confirmed",
      "SentDate": "2026-05-10",
      "ConfirmedDate": "2026-05-12",
      "Mode": "Sea",
      "Lines": [
        {
          "ItemNumber": "SX-SL30",
          "OrderedPurchaseQuantity": 8000,
          "PurchasePrice": 1.8,
          "ConfirmedDeliveryDate": "2026-08-02"
        }
      ]
    },
    {
      "PurchaseOrderNumber": "PO-26045",
      "OrderVendorAccountNumber": "VEND-KR01",
      "Status": "Sent",
      "SentDate": "2026-06-01",
      "ConfirmedDate": null,
      "Mode": "Air",
      "Note": "发出后供应商一直未确认",
      "Lines": [
        {
          "ItemNumber": "HX-IR41",
          "OrderedPurchaseQuantity": 400,
          "PurchasePrice": 24,
          "ConfirmedDeliveryDate": null,
          "PlannedDeliveryDate": "2026-06-30"
        }
      ]
    },
    {
      "PurchaseOrderNumber": "PO-26046",
      "OrderVendorAccountNumber": "VEND-UK01",
      "Status": "Confirmed",
      "SentDate": "2026-06-01",
      "ConfirmedDate": "2026-06-02",
      "Mode": "Air",
      "Lines": [
        {
          "ItemNumber": "SX-HP29",
          "OrderedPurchaseQuantity": 3000,
          "PurchasePrice": 3.2,
          "ConfirmedDeliveryDate": "2026-06-26"
        }
      ]
    },
    {
      "PurchaseOrderNumber": "PO-26047",
      "OrderVendorAccountNumber": "VEND-UK01",
      "Status": "Sent",
      "SentDate": "2026-06-08",
      "ConfirmedDate": null,
      "Mode": "Air",
      "Note": "6/08 MRP run 产出:SX-FR20 空运加急 350",
      "Lines": [
        {
          "ItemNumber": "SX-FR20",
          "OrderedPurchaseQuantity": 350,
          "PurchasePrice": 28,
          "ConfirmedDeliveryDate": null,
          "PlannedDeliveryDate": "2026-06-25"
        }
      ]
    },
    {
      "PurchaseOrderNumber": "PO-26048",
      "OrderVendorAccountNumber": "VEND-KR01",
      "Status": "Confirmed",
      "SentDate": "2026-06-08",
      "ConfirmedDate": "2026-06-10",
      "Mode": "Air",
      "Lines": [
        {
          "ItemNumber": "HX-CA16",
          "OrderedPurchaseQuantity": 500,
          "PurchasePrice": 11,
          "ConfirmedDeliveryDate": "2026-07-01"
        },
        {
          "ItemNumber": "HX-GK08",
          "OrderedPurchaseQuantity": 400,
          "PurchasePrice": 38,
          "ConfirmedDeliveryDate": "2026-07-01"
        }
      ]
    }
  ],
  "DeliverySchedules": [],
  "ProductReceipts": [],
  "VendorInvoices": [],
  "Activities": [],
  "Sequences": {
    "SO": 10243,
    "PO": 26050,
    "ACT": 1,
    "SCH": 1
  }
};
