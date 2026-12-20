"""
Builds data/materials-master.csv (run from real-estate-apis: python data/build-materials-master.py data/materials-master.csv): the master catalogue of Indian
construction materials for Xsite vendors (Xsite-Vendor-Plan.md step 11).

Rules:
- category: one of the 14 VENDOR_CATEGORIES (API + app lists).
- unit: one of the xsite app's material units (components/details/materialform/constants.ts
  UNIT_OPTIONS), so delivered orders merge into project stock (plan step 19).
- masterSku: readable and stable (built from category, brand, grade, size). Never reuse or
  rename a SKU once vendors use it: add a new one instead.
- brand: empty for generic items. Branded items are separate SKUs so builders can compare
  the same product across shops.
- core: 1 = generic everyday item pre-filled (at zero stock) for new vendors in that category.
- gstRate: DEFAULT % only (GST 2.0 rates from 22 Sep 2025); vendors confirm per product.
- hsn: 4-digit chapter heading where well established; blank when unsure.
- price is blank and qtyOnHand 0: vendors set their own.
"""
import csv
import hashlib
import re
import sys

UNITS = {"kg", "bags", "pieces", "brass", "cubic feet", "cubic meter", "liters", "boxes", "sqft", "meter", "sheets", "tons"}
CATEGORIES = [
    "Cement", "Aggregates", "Bricks & Blocks", "Steel", "Chemicals", "Wood & Plywood", "Plumbing",
    "Electrical", "Tiles & Stone", "Paints", "Hardware", "Roofing", "Glass & Aluminium", "Tools & Safety",
]
CAT_CODE = {
    "Cement": "CEM", "Aggregates": "AGG", "Bricks & Blocks": "BRK", "Steel": "STL", "Chemicals": "CHM",
    "Wood & Plywood": "WPL", "Plumbing": "PLB", "Electrical": "ELE", "Tiles & Stone": "TLS", "Paints": "PNT",
    "Hardware": "HDW", "Roofing": "ROF", "Glass & Aluminium": "GLA", "Tools & Safety": "TSF",
}
GST_ALLOWED = {0, 5, 12, 18, 40}

rows = []
seen = set()
names_seen = set()


def slug(*parts):
    s = "-".join(p for p in parts if p)
    s = s.upper().replace("&", "AND").replace("+", "PLUS").replace(".", "P")
    s = re.sub(r"[^A-Z0-9]+", "-", s).strip("-")
    return re.sub(r"-+", "-", s)


def add(category, subcategory, name, unit, gst, *, brand="", grade="", size="", hsn="", tokens="", core=0, reorder=0):
    assert category in CATEGORIES, category
    assert unit in UNITS, (name, unit)
    assert gst in GST_ALLOWED, (name, gst)
    # Built from the product name (names are unique), so it never depends on row order.
    # Long names are cut and given a short hash of the full name, which stays stable.
    sku = f"{CAT_CODE[category]}-{slug(name)}"
    if len(sku) > 56:
        sku = sku[:50].rstrip("-") + "-" + hashlib.sha1(name.encode("utf-8")).hexdigest()[:5].upper()
    assert sku not in seen, ("duplicate SKU", sku, name)
    assert name not in names_seen, ("duplicate name", name)
    seen.add(sku)
    names_seen.add(name)
    # Bagged powders are counted in bags, not kg
    if unit == "kg" and "bag" in size.lower():
        unit = "bags"
    # Local search words: lower case, each once, without words already in the name
    name_words = set(re.findall(r"[a-z0-9]+", name.lower()))
    words = []
    for t in tokens.lower().split():
        if t not in words and t not in name_words:
            words.append(t)
    tokens = " ".join(words)
    rows.append({
        "masterSku": sku, "name": name, "category": category, "subcategory": subcategory, "brand": brand,
        "grade": grade, "size": size, "unit": unit, "price": "", "gstRate": gst, "hsn": hsn,
        "qtyOnHand": 0, "reorderLevel": reorder, "searchTokens": tokens, "core": core,
    })


# ─────────────────────────────────────────────────────────────────────────────
# CEMENT (bags of 50 kg unless noted) — GST 18% since 22 Sep 2025
# ─────────────────────────────────────────────────────────────────────────────
CEM_TOK = "cement siment siment bori bag"
for grade, label in [("OPC 43", "OPC 43 Grade Cement"), ("OPC 53", "OPC 53 Grade Cement"), ("PPC", "PPC Cement"), ("PSC", "PSC Cement"), ("PCC", "Composite Cement (PCC)")]:
    add("Cement", "Grey cement", f"{label} (50 kg)", "bags", 18, grade=grade, size="50 kg", hsn="2523", tokens=CEM_TOK + " " + grade.lower(), core=1, reorder=50)

CEMENT_BRANDS = {
    "UltraTech": ["OPC 43", "OPC 53", "PPC", "PSC"],
    "ACC": ["OPC 43", "OPC 53", "PPC", "PSC", "PCC"],
    "Ambuja": ["OPC 53", "PPC", "PCC"],
    "Shree": ["OPC 43", "OPC 53", "PPC"],
    "Bangur": ["OPC 53", "PPC"],
    "Dalmia": ["OPC 43", "OPC 53", "PPC", "PSC"],
    "JK Cement": ["OPC 43", "OPC 53", "PPC"],
    "JK Lakshmi": ["OPC 43", "OPC 53", "PPC", "PSC"],
    "Ramco": ["OPC 43", "OPC 53", "PPC", "PSC"],
    "Birla A1": ["OPC 43", "OPC 53", "PPC"],
    "MP Birla": ["OPC 43", "OPC 53", "PPC", "PSC"],
    "Nuvoco": ["OPC 53", "PPC", "PSC", "PCC"],
    "JSW Cement": ["OPC 53", "PPC", "PSC", "PCC"],
    "Chettinad": ["OPC 43", "OPC 53", "PPC"],
    "Bharathi": ["OPC 43", "OPC 53", "PPC"],
    "Penna": ["OPC 43", "OPC 53", "PPC"],
    "India Cements (Sankar)": ["OPC 43", "OPC 53", "PPC"],
    "Maha Cement": ["OPC 43", "OPC 53", "PPC"],
    "Star Cement": ["OPC 43", "OPC 53", "PPC"],
    "Wonder Cement": ["OPC 43", "OPC 53", "PPC"],
    "Mangalam": ["OPC 43", "OPC 53", "PPC"],
    "Heidelberg (mycem)": ["OPC 43", "OPC 53", "PPC"],
    "Prism (Champion)": ["OPC 43", "OPC 53", "PPC"],
    "Sagar Cements": ["OPC 43", "OPC 53", "PPC"],
    "Kesoram (Birla Shakti)": ["OPC 43", "OPC 53", "PPC"],
    "Orient Cement": ["OPC 43", "OPC 53", "PPC"],
    "Zuari": ["OPC 43", "OPC 53", "PPC"],
    "Coromandel King": ["OPC 43", "OPC 53", "PPC"],
    "Jaypee": ["OPC 43", "OPC 53", "PPC"],
    "Sanghi": ["OPC 43", "OPC 53", "PPC"],
}
for brand, grades in CEMENT_BRANDS.items():
    for g in grades:
        add("Cement", "Grey cement", f"{brand} {g} Cement (50 kg)", "bags", 18, brand=brand, grade=g, size="50 kg", hsn="2523", tokens=CEM_TOK + " " + g.lower(), reorder=50)

# Premium lines well established in the market
for brand, line, g in [
    ("UltraTech", "UltraTech Super", "PPC"), ("UltraTech", "UltraTech Weather Plus", "PPC"),
    ("ACC", "ACC Gold Water Shield", "PCC"), ("ACC", "ACC F2R", "OPC 53"), ("ACC", "ACC Concrete+", "PCC"),
    ("Ambuja", "Ambuja Plus", "PPC"), ("Ambuja", "Ambuja Kawach", "PPC"), ("Ambuja", "Ambuja Buildcem", "PCC"),
    ("Dalmia", "Dalmia DSP", "PSC"), ("Shree", "Shree Jung Rodhak", "PPC"), ("Ramco", "Ramco Supergrade", "PCC"),
    ("JK Cement", "JK Super Strong", "OPC 53"), ("Nuvoco", "Nuvoco Concreto", "PSC"), ("Nuvoco", "Nuvoco Duraguard", "PPC"),
]:
    add("Cement", "Premium cement", f"{line} Cement (50 kg)", "bags", 18, brand=brand, size="50 kg", hsn="2523", tokens=CEM_TOK + " premium", reorder=30)

# White cement and speciality
for size in ["1 kg", "5 kg", "40 kg"]:
    add("Cement", "White cement", f"White Cement ({size})", "bags", 18, size=size, hsn="2523", tokens="white cement safed cement", core=1 if size == "40 kg" else 0, reorder=10)
for brand in ["Birla White", "JK White"]:
    for size in ["1 kg", "5 kg", "40 kg"]:
        add("Cement", "White cement", f"{brand} White Cement ({size})", "bags", 18, brand=brand, size=size, hsn="2523", tokens="white cement safed cement", reorder=10)
add("Cement", "Speciality cement", "Sulphate Resisting Cement (SRC) (50 kg)", "bags", 18, grade="SRC", size="50 kg", hsn="2523", tokens=CEM_TOK + " src sulphate", reorder=20)
add("Cement", "Speciality cement", "Rapid Hardening Cement (50 kg)", "bags", 18, grade="RHC", size="50 kg", hsn="2523", tokens=CEM_TOK + " rapid", reorder=20)
add("Cement", "Speciality cement", "Masonry Cement (50 kg)", "bags", 18, grade="Masonry", size="50 kg", hsn="2523", tokens=CEM_TOK + " masonry", reorder=20)

# Ready-mix concrete and dry mortars
for g in ["M10", "M15", "M20", "M25", "M30", "M35", "M40"]:
    add("Cement", "Ready-mix concrete", f"Ready-Mix Concrete {g}", "cubic meter", 18, grade=g, hsn="3824", tokens="rmc ready mix concrete transit mixer " + g.lower(), core=1 if g in ("M20", "M25") else 0, reorder=0)
for name, size in [("Ready-Mix Plaster", "40 kg"), ("Ready-Mix Mortar for Masonry", "40 kg"), ("AAC Block Jointing Mortar", "40 kg"), ("Dry Concrete Mix (DIY)", "40 kg")]:
    add("Cement", "Dry mortar", f"{name} ({size})", "bags", 18, size=size, hsn="3824", tokens="ready mortar plaster masala", core=1 if "Plaster" in name or "Jointing" in name else 0, reorder=20)

# ─────────────────────────────────────────────────────────────────────────────
# AGGREGATES (brass = 100 cft) — sand & stone GST 5%
# ─────────────────────────────────────────────────────────────────────────────
SAND_TOK = "sand reti ret retti balu baalu valu vaalu isuka maral"
for name, grade, tok, core in [
    ("River Sand", "Natural", "river sand nadi reti", 1),
    ("M-Sand (Concrete Grade)", "Manufactured", "msand m sand crush sand robo sand", 1),
    ("P-Sand (Plaster Grade)", "Manufactured", "psand plaster sand fine sand", 1),
    ("Crushed Sand (VSI)", "Manufactured", "crush sand vsi sand", 0),
    ("Plaster Sand (Sieved River Sand)", "Natural", "plaster sand chalni sand", 0),
    ("Filling Sand", "Natural", "filling sand bharai", 0),
    ("Sea Sand (Washed)", "Natural", "sea sand", 0),
]:
    add("Aggregates", "Sand", name, "brass", 5, grade=grade, hsn="2505", tokens=SAND_TOK + " " + tok, core=core, reorder=2)

AGG_TOK = "aggregate gitti giti khadi kapchi jelly jalli metal blue metal stone chips"
for size, core in [("6 mm", 0), ("10 mm", 1), ("12 mm", 0), ("20 mm", 1), ("40 mm", 1), ("63 mm", 0)]:
    add("Aggregates", "Crushed stone", f"Crushed Stone Aggregate {size}", "brass", 5, size=size, hsn="2517", tokens=AGG_TOK, core=core, reorder=2)
for name, tok, core, hsn in [
    ("Stone Dust (Crusher Dust)", "stone dust crusher dust chura", 1, "2517"),
    ("Granular Sub-Base (GSB)", "gsb road base", 0, "2517"),
    ("Wet Mix Macadam (WMM)", "wmm road", 0, "2517"),
    ("Murrum (Filling Soil)", "murum moorum murrum bharai mati", 1, "2530"),
    ("Red Soil (Garden Soil)", "red soil lal mati garden", 0, "2530"),
    ("Boulders / Rubble", "boulder rubble dagad patthar size stone", 1, "2516"),
    ("Size Stone (Dressed)", "size stone ghadai dagad", 0, "2516"),
    ("River Pebbles (Landscape)", "pebbles gote", 0, "2517"),
]:
    add("Aggregates", "Fill & base", name, "brass", 5, hsn=hsn, tokens=tok, core=core, reorder=2)
add("Aggregates", "Fill & base", "Fly Ash (Loose)", "tons", 5, hsn="2621", tokens="fly ash rakh", reorder=5)
add("Aggregates", "Sand", "River Sand (per ton)", "tons", 5, grade="Natural", hsn="2505", tokens=SAND_TOK + " ton", reorder=10)
add("Aggregates", "Sand", "M-Sand (per ton)", "tons", 5, grade="Manufactured", hsn="2505", tokens=SAND_TOK + " msand ton", reorder=10)
for size in ["10 mm", "20 mm", "40 mm"]:
    add("Aggregates", "Crushed stone", f"Crushed Stone Aggregate {size} (per ton)", "tons", 5, size=size, hsn="2517", tokens=AGG_TOK + " ton", reorder=10)

# ─────────────────────────────────────────────────────────────────────────────
# BRICKS & BLOCKS — clay/fly-ash bricks 12% (special scheme), concrete products 18%
# ─────────────────────────────────────────────────────────────────────────────
BRK_TOK = "brick bricks eent int ita veet itta"
for name, size, core in [
    ("Red Clay Brick (First Class)", "230x110x75 mm", 1),
    ("Red Clay Brick (Second Class)", "230x110x75 mm", 0),
    ("Red Clay Brick (Modular)", "190x90x90 mm", 0),
    ("Wire-Cut Clay Brick", "230x110x75 mm", 0),
    ("Table-Moulded Exposed Brick", "230x110x75 mm", 0),
]:
    add("Bricks & Blocks", "Clay bricks", name, "pieces", 12, size=size, hsn="6901", tokens=BRK_TOK + " lal eent red", core=core, reorder=2000)
for name, size, core in [("Fly Ash Brick", "230x110x75 mm", 1), ("Fly Ash Brick", "230x100x75 mm", 0), ("Fly Ash Brick (Modular)", "190x90x90 mm", 0)]:
    add("Bricks & Blocks", "Fly ash bricks", f"{name} {size}", "pieces", 12, size=size, hsn="6815", tokens=BRK_TOK + " fly ash", core=core, reorder=2000)
add("Bricks & Blocks", "Sand-lime bricks", "Sand-Lime Brick 230x110x75 mm", "pieces", 5, size="230x110x75 mm", hsn="6810", tokens=BRK_TOK + " sand lime", reorder=2000)

AAC_TOK = "aac block siporex light weight block"
for t in [75, 100, 125, 150, 200, 230, 250, 300]:
    add("Bricks & Blocks", "AAC blocks", f"AAC Block 600x200x{t} mm", "pieces", 18, size=f"600x200x{t} mm", hsn="6810", tokens=AAC_TOK, core=1 if t in (100, 150, 200) else 0, reorder=300)
for brand in ["Magicrete", "Biltech", "Siporex", "UltraTech Xtralite", "HIL Aerocon", "Renacon"]:
    for t in [100, 150, 200, 230]:
        add("Bricks & Blocks", "AAC blocks", f"{brand} AAC Block 600x200x{t} mm", "pieces", 18, brand=brand, size=f"600x200x{t} mm", hsn="6810", tokens=AAC_TOK, reorder=300)

BLK_TOK = "block concrete block cement block"
for kind in ["Solid", "Hollow"]:
    for inch, mm in [("4 inch", 100), ("6 inch", 150), ("8 inch", 200)]:
        add("Bricks & Blocks", "Concrete blocks", f"{kind} Concrete Block {inch} (400x200x{mm} mm)", "pieces", 18, grade=kind, size=f"400x200x{mm} mm", hsn="6810", tokens=BLK_TOK + " " + kind.lower(), core=1 if inch in ("4 inch", "6 inch") else 0, reorder=300)
add("Bricks & Blocks", "Concrete blocks", "CLC Block 600x200x100 mm", "pieces", 18, size="600x200x100 mm", hsn="6810", tokens=BLK_TOK + " clc foam", reorder=300)
add("Bricks & Blocks", "Concrete blocks", "CLC Block 600x200x200 mm", "pieces", 18, size="600x200x200 mm", hsn="6810", tokens=BLK_TOK + " clc foam", reorder=300)
add("Bricks & Blocks", "Concrete blocks", "Interlocking Concrete Brick", "pieces", 18, size="300x150x100 mm", hsn="6810", tokens=BLK_TOK + " interlocking", reorder=300)
for brand, size in [("Wienerberger Porotherm", "400x200x200 mm"), ("Wienerberger Porotherm", "400x200x150 mm"), ("Wienerberger Porotherm", "400x200x100 mm")]:
    add("Bricks & Blocks", "Clay blocks", f"{brand} Hollow Clay Block {size}", "pieces", 12, brand="Wienerberger", size=size, hsn="6901", tokens=BRK_TOK + " porotherm hollow clay", reorder=300)

PAV_TOK = "paver paving block tiles kerb parking"
for shape in ["Zig-Zag", "I-Shape", "Rectangle", "Cosmic", "Unipaver"]:
    for t in ["60 mm", "80 mm"]:
        add("Bricks & Blocks", "Paver blocks", f"Paver Block {shape} {t}", "sqft", 18, grade=shape, size=t, hsn="6810", tokens=PAV_TOK, core=1 if shape in ("Zig-Zag", "I-Shape") and t == "60 mm" else 0, reorder=500)
for name, size in [("Kerb Stone", "300x300x150 mm"), ("Kerb Stone", "450x300x150 mm"), ("Grass Paver", "400x400x80 mm")]:
    add("Bricks & Blocks", "Paver blocks", f"{name} {size}", "pieces", 18, size=size, hsn="6810", tokens=PAV_TOK, reorder=100)
for mm in [15, 20, 25, 40, 50, 75]:
    add("Bricks & Blocks", "Cover blocks", f"Concrete Cover Block {mm} mm", "pieces", 18, size=f"{mm} mm", hsn="6810", tokens="cover block spacer kava cover", core=1 if mm in (25, 40, 50) else 0, reorder=1000)
for name in ["Concrete Jali Block", "Terracotta Jali", "Precast Compound Wall Panel", "Precast Compound Wall Pole"]:
    add("Bricks & Blocks", "Precast", name, "pieces", 18 if "Terracotta" not in name else 12, hsn="6810" if "Terracotta" not in name else "6905", tokens="precast jali compound wall", reorder=20)

# ─────────────────────────────────────────────────────────────────────────────
# STEEL — 18%
# ─────────────────────────────────────────────────────────────────────────────
TMT_TOK = "tmt saria sariya sarya rod bar steel chad sallya lokhand"
TMT_DIAS = [8, 10, 12, 16, 20, 25, 28, 32]
for grade in ["Fe 415", "Fe 500", "Fe 500D", "Fe 550", "Fe 550D", "Fe 600"]:
    for d in TMT_DIAS:
        add("Steel", "TMT bars", f"TMT Bar {d} mm {grade}", "kg", 18, grade=grade, size=f"{d} mm", hsn="7214", tokens=TMT_TOK + f" {d}mm", core=1 if grade in ("Fe 500", "Fe 500D", "Fe 550D") and d in (8, 10, 12, 16, 20, 25) else 0, reorder=500)
TMT_BRANDS = {
    "Tata Tiscon": "Fe 550SD", "JSW Neosteel": "Fe 550D", "SAIL": "Fe 500D", "Jindal Panther": "Fe 550D",
    "Vizag Steel (RINL)": "Fe 500D", "Kamdhenu": "Fe 550D", "Shyam Steel": "Fe 550D", "SRMB": "Fe 550D",
    "Rathi": "Fe 550D", "Kamachi": "Fe 550D", "Agni Steels": "Fe 550D",
    "Sunvik": "Fe 550D", "Prime Gold": "Fe 550D", "Radha TMT": "Fe 550D", "Captain TMT": "Fe 550D",
    "Amba Shakti": "Fe 550D", "ARS Steels": "Fe 550D",
}
for brand, grade in TMT_BRANDS.items():
    for d in [8, 10, 12, 16, 20, 25, 32]:
        add("Steel", "TMT bars", f"{brand} TMT Bar {d} mm {grade}", "kg", 18, brand=brand, grade=grade, size=f"{d} mm", hsn="7214", tokens=TMT_TOK + f" {d}mm", reorder=500)

for g in ["18 SWG", "20 SWG", "22 SWG"]:
    add("Steel", "Binding wire", f"Binding Wire {g}", "kg", 18, size=g, hsn="7217", tokens="binding wire bandhai taar tar bandhani", core=1 if g in ("18 SWG", "20 SWG") else 0, reorder=50)

for size in ["25x25x3", "25x25x5", "35x35x5", "40x40x5", "40x40x6", "50x50x5", "50x50x6", "65x65x6", "75x75x6", "75x75x8", "100x100x8"]:
    add("Steel", "Structural steel", f"MS Angle {size} mm", "kg", 18, size=f"{size} mm", hsn="7216", tokens="ms angle angle iron L patti", core=1 if size in ("40x40x5", "50x50x5") else 0, reorder=200)
for size in ["ISMC 75", "ISMC 100", "ISMC 125", "ISMC 150", "ISMC 200", "ISMC 250"]:
    add("Steel", "Structural steel", f"MS Channel {size}", "kg", 18, size=size, hsn="7216", tokens="ms channel c channel", reorder=200)
for size in ["ISMB 100", "ISMB 125", "ISMB 150", "ISMB 200", "ISMB 250", "ISMB 300", "ISMB 400"]:
    add("Steel", "Structural steel", f"MS Beam {size}", "kg", 18, size=size, hsn="7216", tokens="ms beam i beam girder joist", reorder=200)
for size in ["25x3", "25x5", "32x5", "40x5", "40x6", "50x5", "50x6", "65x8", "75x10"]:
    add("Steel", "Structural steel", f"MS Flat {size} mm", "kg", 18, size=f"{size} mm", hsn="7216", tokens="ms flat patti flat bar", reorder=200)
for d in [6, 8, 10, 12, 16, 20, 25, 32]:
    add("Steel", "Structural steel", f"MS Round Bar {d} mm", "kg", 18, size=f"{d} mm", hsn="7214", tokens="ms round bar rod plain", reorder=200)
for d in [10, 12, 16, 20, 25]:
    add("Steel", "Structural steel", f"MS Square Bar {d} mm", "kg", 18, size=f"{d} mm", hsn="7214", tokens="ms square bar grill", reorder=200)
for t in [2, 3, 4, 5, 6, 8, 10, 12, 16, 20]:
    add("Steel", "Plates & sheets", f"MS Plate {t} mm", "kg", 18, size=f"{t} mm", hsn="7208", tokens="ms plate patra plate", reorder=200)
for t in [3, 4, 5, 6]:
    add("Steel", "Plates & sheets", f"MS Chequered Plate {t} mm", "kg", 18, size=f"{t} mm", hsn="7208", tokens="chequered plate checker plate", reorder=100)
for t in ["0.8 mm", "1 mm", "1.2 mm", "1.6 mm", "2 mm"]:
    add("Steel", "Plates & sheets", f"MS Sheet (CR) {t}", "kg", 18, size=t, hsn="7209", tokens="ms sheet cr sheet patra", reorder=100)
for size in ["20x20", "25x25", "32x32", "38x38", "40x40", "50x50", "60x60", "72x72", "80x80", "100x100"]:
    for t in ["1.6 mm", "2 mm", "2.5 mm"]:
        add("Steel", "Hollow sections", f"MS Square Hollow Section {size} mm x {t}", "kg", 18, size=f"{size} mm", grade=t, hsn="7306", tokens="ms square pipe box pipe hollow section shs", reorder=100)
for size in ["40x20", "50x25", "60x40", "80x40", "96x48", "100x50", "122x61"]:
    for t in ["1.6 mm", "2 mm", "2.5 mm"]:
        add("Steel", "Hollow sections", f"MS Rectangular Hollow Section {size} mm x {t}", "kg", 18, size=f"{size} mm", grade=t, hsn="7306", tokens="ms rectangular pipe rhs hollow section", reorder=100)
for nb in ["15 NB", "20 NB", "25 NB", "32 NB", "40 NB", "50 NB", "65 NB", "80 NB", "100 NB"]:
    for cls in ["Light", "Medium", "Heavy"]:
        add("Steel", "MS pipes", f"MS ERW Pipe {nb} {cls}", "kg", 18, size=nb, grade=cls, hsn="7306", tokens="ms pipe erw pipe black pipe", reorder=100)
for brand in ["Tata Steel", "JSW", "Jindal", "APL Apollo", "SAIL"]:
    for item in ["MS Angle 50x50x5 mm", "MS Channel ISMC 100", "MS Beam ISMB 150", "MS Plate 6 mm"]:
        add("Steel", "Structural steel", f"{brand} {item}", "kg", 18, brand=brand, size=item, hsn="7216", tokens="structural steel", reorder=200)
for brand in ["APL Apollo", "Tata Structura", "Jindal Star", "Hi-Tech Pipes", "Surya Roshni"]:
    for size in ["25x25 mm x 1.6 mm", "40x40 mm x 2 mm", "50x25 mm x 1.6 mm", "100x50 mm x 2.5 mm"]:
        add("Steel", "Hollow sections", f"{brand} Hollow Section {size}", "kg", 18, brand=brand, size=size, hsn="7306", tokens="hollow section box pipe", reorder=100)

SHUT_TOK = "centring centering sentring shuttering formwork"
for name, size, unit in [
    ("Steel Shuttering Plate", "600x300 mm", "pieces"), ("Steel Shuttering Plate", "900x600 mm", "pieces"), ("Steel Shuttering Plate", "1200x600 mm", "pieces"),
    ("Adjustable Steel Prop (Telescopic)", "2-3.5 m", "pieces"), ("Adjustable Steel Prop (Telescopic)", "3-4.5 m", "pieces"),
    ("Cup-Lock Vertical", "3 m", "pieces"), ("Cup-Lock Vertical", "2 m", "pieces"), ("Cup-Lock Ledger", "1.2 m", "pieces"), ("Cup-Lock Ledger", "1.5 m", "pieces"),
    ("Base Jack", "600 mm", "pieces"), ("U-Jack / Head Jack", "600 mm", "pieces"), ("Scaffolding Pipe (MS)", "6 m", "pieces"),
    ("Scaffolding Coupler (Fixed/Swivel)", "Standard", "pieces"), ("Column Box Shuttering", "Adjustable", "pieces"), ("Walkway Plank (Steel)", "1.2 m", "pieces"),
    ("Tie Rod with Wing Nut", "16 mm", "pieces"), ("Shuttering Clamp", "Standard", "pieces"),
]:
    add("Steel", "Centring & shuttering", f"{name} {size}", unit, 18, size=size, hsn="7308", tokens=SHUT_TOK + " " + name.lower(), core=1 if name in ("Steel Shuttering Plate", "Adjustable Steel Prop (Telescopic)") and size in ("900x600 mm", "2-3.5 m") else 0, reorder=50)
for size in ["2.5 mm 2x2 inch", "3 mm 3x3 inch", "4 mm 4x4 inch", "4 mm 6x6 inch"]:
    add("Steel", "Mesh & fencing", f"Welded Wire Mesh {size}", "sqft", 18, size=size, hsn="7314", tokens="welded mesh jali wire mesh", reorder=200)
add("Steel", "Mesh & fencing", "Chicken Mesh (Plaster Mesh)", "sqft", 18, hsn="7314", tokens="chicken mesh plaster mesh jali", core=1, reorder=200)
add("Steel", "Mesh & fencing", "Expanded Metal Mesh", "sqft", 18, hsn="7314", tokens="expanded mesh jali", reorder=100)

# ─────────────────────────────────────────────────────────────────────────────
# CHEMICALS — 18%
# ─────────────────────────────────────────────────────────────────────────────
CHM = [
    # (subcategory, name, unit, size, tokens, core)
    ("Waterproofing", "Integral Liquid Waterproofing Compound", "liters", "1 L / 5 L / 20 L", "waterproof leakage seepage lw", 1),
    ("Waterproofing", "Integral Waterproofing Powder", "kg", "1 kg / 5 kg", "waterproof powder", 0),
    ("Waterproofing", "Two-Component Cementitious Waterproof Coating", "kg", "20 kg kit", "waterproof coating 2k bathroom terrace", 1),
    ("Waterproofing", "Acrylic Elastomeric Roof Coating", "liters", "4 L / 20 L", "roof coating terrace white coating", 1),
    ("Waterproofing", "Bitumen Primer", "liters", "20 L", "bitumen primer dambar", 0),
    ("Waterproofing", "Bituminous Waterproof Coating", "liters", "20 L", "bitumen coating dambar", 0),
    ("Waterproofing", "APP Membrane 3 mm (10 sq m roll)", "pieces", "10 sq m roll", "membrane app roll bitumen sheet", 0),
    ("Waterproofing", "APP Membrane 4 mm (10 sq m roll)", "pieces", "10 sq m roll", "membrane app roll bitumen sheet", 0),
    ("Waterproofing", "PU Waterproof Coating", "kg", "20 kg", "pu coating polyurethane", 0),
    ("Waterproofing", "Crystalline Waterproofing", "kg", "25 kg", "crystalline waterproof", 0),
    ("Waterproofing", "Exterior Wall Waterproofing Coating", "liters", "4 L / 20 L", "exterior waterproof damp", 0),
    ("Waterproofing", "Fibre Mesh Reinforcement (Waterproofing)", "sqft", "1 m wide roll", "fibre mesh", 0),
    ("Admixtures", "Superplasticizer (PCE-based)", "liters", "20 L / 200 L", "admixture plasticizer superplasticizer pce", 1),
    ("Admixtures", "Plasticizer (Lignosulphonate)", "liters", "20 L / 200 L", "admixture plasticizer", 0),
    ("Admixtures", "Accelerator Admixture", "liters", "20 L", "accelerator quick set", 0),
    ("Admixtures", "Retarder Admixture", "liters", "20 L", "retarder", 0),
    ("Bonding & repair", "SBR Latex Bonding Agent", "liters", "1 L / 5 L / 20 L", "bonding agent latex sbr jod", 1),
    ("Bonding & repair", "Acrylic Bonding Agent", "liters", "1 L / 5 L / 20 L", "bonding agent acrylic", 0),
    ("Bonding & repair", "Epoxy Bonding Agent (Old to New Concrete)", "kg", "1 kg kit", "epoxy bonding", 0),
    ("Bonding & repair", "Polymer Modified Repair Mortar", "kg", "25 kg", "repair mortar crack", 0),
    ("Bonding & repair", "Non-Shrink Cementitious Grout", "kg", "25 kg", "grout non shrink base plate", 0),
    ("Bonding & repair", "Crack Filler Paste", "kg", "1 kg / 5 kg", "crack filler paste daraar", 1),
    ("Bonding & repair", "Epoxy Mortar", "kg", "5 kg kit", "epoxy mortar", 0),
    ("Tile adhesives & grouts", "Tile Adhesive Type 1 (C1)", "kg", "20 kg bag", "tile adhesive tile chemical tile masala c1", 1),
    ("Tile adhesives & grouts", "Tile Adhesive Type 2 (C2) for Vitrified", "kg", "20 kg bag", "tile adhesive vitrified c2", 1),
    ("Tile adhesives & grouts", "Tile Adhesive Type 3 (C2TE) for Large Tiles", "kg", "20 kg bag", "tile adhesive large format", 0),
    ("Tile adhesives & grouts", "Stone Adhesive (Granite/Marble)", "kg", "20 kg bag", "stone adhesive granite cladding", 0),
    ("Tile adhesives & grouts", "Cementitious Tile Grout", "kg", "1 kg", "tile grout joint filler", 1),
    ("Tile adhesives & grouts", "Epoxy Tile Grout", "kg", "1 kg / 5 kg kit", "epoxy grout", 1),
    ("Tile adhesives & grouts", "Tile Spacer 2 mm (pack of 100)", "pieces", "pack of 100", "tile spacer", 0),
    ("Tile adhesives & grouts", "Tile Spacer 3 mm (pack of 100)", "pieces", "pack of 100", "tile spacer", 0),
    ("Concreting aids", "Curing Compound", "liters", "20 L / 200 L", "curing compound", 0),
    ("Concreting aids", "Shuttering Oil (Mould Release)", "liters", "20 L / 200 L", "shuttering oil deshuttering oil mobil", 1),
    ("Concreting aids", "Concrete Hardener (Floor)", "kg", "25 kg", "floor hardener", 0),
    ("Concreting aids", "Surface Retarder", "liters", "20 L", "surface retarder exposed aggregate", 0),
    ("Plasters", "Gypsum Plaster", "bags", "25 kg", "gypsum plaster", 0),
    ("Plasters", "Plaster of Paris (POP)", "bags", "25 kg / 40 kg", "pop plaster of paris", 1),
    ("Plasters", "Lime (Chuna)", "kg", "25 kg", "lime chuna", 0),
    ("Pest control", "Anti-Termite Treatment Chemical (Imidacloprid 30.5% SC)", "liters", "1 L / 5 L", "anti termite deemak", 1),
    ("Pest control", "Anti-Termite Treatment Chemical (Chlorpyrifos 20% EC)", "liters", "1 L / 5 L", "anti termite deemak", 0),
    ("Sealants", "Silicone Sealant (Neutral)", "pieces", "280 ml cartridge", "silicone sealant", 1),
    ("Sealants", "Silicone Sealant (Acetic)", "pieces", "280 ml cartridge", "silicone sealant glass", 0),
    ("Sealants", "PU Joint Sealant", "pieces", "600 ml sausage", "pu sealant expansion joint", 0),
    ("Sealants", "Polysulphide Sealant", "kg", "1 kg / 5 kg kit", "polysulphide sealant", 0),
    ("Sealants", "PU Foam Filler", "pieces", "750 ml can", "pu foam gap filler", 0),
    ("Sealants", "Acrylic Crack Sealant", "pieces", "280 ml cartridge", "acrylic sealant", 0),
    ("Sealants", "Epoxy Putty (M-Seal type)", "pieces", "100 g", "epoxy putty mseal leak", 0),
]
for sub, name, unit, size, tok, core in CHM:
    add("Chemicals", sub, name, unit, 18, size=size, hsn="3214" if sub in ("Tile adhesives & grouts", "Sealants") else ("3824" if sub not in ("Plasters", "Pest control") else ("2520" if "Gypsum" in name or "Paris" in name else ("2522" if "Lime" in name else "3808"))), tokens=tok, core=core, reorder=10)
CHM_BRANDS = {
    "Dr. Fixit": ["Integral Liquid Waterproofing Compound (LW+)", "Two-Component Waterproof Coating (Pidifin 2K)", "Roof Waterproofing Coating (Roofseal)", "Exterior Wall Waterproofing (Raincoat)", "SBR Latex Bonding Agent (URP)", "Crack Filler Paste (Crack-X)", "Bathroom Waterproofing Coating", "Fibre Mesh"],
    "Fosroc": ["Superplasticizer (Conplast SP430)", "Integral Waterproofing (Conplast WL)", "Cementitious Waterproof Coating (Brushbond)", "Non-Shrink Grout (Conbextra GP2)", "SBR Bonding Agent (Nitobond SBR)", "Curing Compound (Concure)"],
    "Sika": ["Latex Bonding Agent (Sika Latex Power)", "Superplasticizer", "Integral Waterproofing", "Two-Component Waterproof Coating", "Tile Adhesive", "Repair Mortar"],
    "Asian Paints SmartCare": ["Damp Proof Coating", "Waterproof Terrace Coating", "Integral Waterproofing", "Tile Adhesive", "Epoxy Grout"],
    "Berger": ["Waterproofing Coating", "Integral Waterproofing", "Tile Adhesive"],
    "MYK Laticrete": ["Tile Adhesive C1", "Tile Adhesive C2", "Cementitious Grout", "Epoxy Grout", "Stone Adhesive"],
    "Roff": ["Tile Adhesive C1", "Tile Adhesive C2", "Cementitious Grout", "Epoxy Grout", "Stone Adhesive"],
    "Kerakoll": ["Tile Adhesive C2", "Epoxy Grout"],
    "Ardex Endura": ["Tile Adhesive C1", "Tile Adhesive C2", "Epoxy Grout", "Waterproofing Coating"],
    "Saint-Gobain Weber": ["Tile Adhesive C2", "Cementitious Grout", "Waterproofing Coating"],
    "Saint-Gobain Gyproc": ["Gypsum Plaster", "Joint Compound"],
    "Pidilite": ["Silicone Sealant", "PU Foam", "Epoxy Putty (M-Seal)", "Fevicol SH Wood Adhesive"],
}
for brand, items in CHM_BRANDS.items():
    for item in items:
        unit = "liters" if any(k in item for k in ("Liquid", "Latex", "Superplasticizer", "Curing", "Bonding", "Integral Waterproofing (Conplast")) else ("pieces" if any(k in item for k in ("Sealant", "Foam", "Putty (M-Seal)", "Mesh")) else "kg")
        sub = "Tile adhesives & grouts" if any(k in item for k in ("Tile", "Grout", "Stone Adhesive")) else ("Sealants" if any(k in item for k in ("Sealant", "Foam", "M-Seal")) else ("Plasters" if "Gypsum" in item or "Joint Compound" in item else ("Admixtures" if "plasticizer" in item.lower() else ("Bonding & repair" if any(k in item for k in ("Bonding", "Latex", "Grout", "Mortar", "Crack")) else "Waterproofing"))))
        cat = "Wood & Plywood" if "Wood Adhesive" in item else "Chemicals"
        if cat == "Wood & Plywood":
            continue  # added under Wood & Plywood
        add(cat, sub, f"{brand} {item}", unit, 18, brand=brand, hsn="3214" if sub in ("Tile adhesives & grouts", "Sealants") else "3824", tokens="waterproof chemical " + item.lower(), reorder=10)

# ─────────────────────────────────────────────────────────────────────────────
# WOOD & PLYWOOD — 18%
# ─────────────────────────────────────────────────────────────────────────────
PLY_TOK = "plywood ply board"
PLY_THK = [4, 6, 9, 12, 16, 19, 25]
for grade, tok in [("MR (Commercial)", "mr commercial"), ("BWR", "bwr"), ("BWP (Marine)", "bwp marine waterproof"), ("Fire Retardant", "fr fire")]:
    for t in PLY_THK:
        add("Wood & Plywood", "Plywood", f"Plywood {grade} {t} mm (8x4 ft)", "sheets", 18, grade=grade, size=f"{t} mm 8x4 ft", hsn="4412", tokens=PLY_TOK + " " + tok, core=1 if grade in ("MR (Commercial)", "BWP (Marine)") and t in (6, 12, 19) else 0, reorder=20)
PLY_BRANDS = ["Century Ply", "Greenply", "Kitply", "Archidply", "Duroply", "Sharon Ply", "Austin Plywood", "Uniply", "Merino Ply"]
for brand in PLY_BRANDS:
    for grade in ["MR (Commercial)", "BWP (Marine)"]:
        for t in [6, 12, 19]:
            add("Wood & Plywood", "Plywood", f"{brand} Plywood {grade} {t} mm (8x4 ft)", "sheets", 18, brand=brand, grade=grade, size=f"{t} mm 8x4 ft", hsn="4412", tokens=PLY_TOK, reorder=20)
for t in [12, 18]:
    add("Wood & Plywood", "Plywood", f"Film-Faced Shuttering Plywood {t} mm (8x4 ft)", "sheets", 18, grade="Shuttering", size=f"{t} mm 8x4 ft", hsn="4412", tokens=PLY_TOK + " shuttering centring film faced", core=1 if t == 12 else 0, reorder=20)
for t in [19, 25]:
    add("Wood & Plywood", "Boards", f"Blockboard {t} mm (8x4 ft)", "sheets", 18, size=f"{t} mm 8x4 ft", hsn="4412", tokens="blockboard block board", core=1 if t == 19 else 0, reorder=10)
for t in [6, 12, 18, 25]:
    add("Wood & Plywood", "Boards", f"MDF Board {t} mm (8x4 ft)", "sheets", 18, size=f"{t} mm 8x4 ft", hsn="4411", tokens="mdf board", reorder=10)
    add("Wood & Plywood", "Boards", f"HDHMR Board {t} mm (8x4 ft)", "sheets", 18, size=f"{t} mm 8x4 ft", hsn="4411", tokens="hdhmr hdf board", reorder=10)
for t in [12, 18]:
    add("Wood & Plywood", "Boards", f"Pre-Laminated Particle Board {t} mm (8x4 ft)", "sheets", 18, size=f"{t} mm 8x4 ft", hsn="4410", tokens="particle board prelam", reorder=10)
for brand in ["Greenpanel", "Action Tesa", "Century Prowud"]:
    for t in [12, 18]:
        add("Wood & Plywood", "Boards", f"{brand} MDF/HDHMR Board {t} mm (8x4 ft)", "sheets", 18, brand=brand, size=f"{t} mm 8x4 ft", hsn="4411", tokens="mdf hdhmr board", reorder=10)
for t in ["0.8 mm", "1 mm"]:
    add("Wood & Plywood", "Laminates & veneer", f"Decorative Laminate {t} (8x4 ft)", "sheets", 18, size=f"{t} 8x4 ft", tokens="laminate sunmica mica formica", core=1 if t == "1 mm" else 0, reorder=20)
for brand in ["Merino", "Greenlam", "Century Laminates", "Royale Touche", "Virgo"]:
    add("Wood & Plywood", "Laminates & veneer", f"{brand} Decorative Laminate 1 mm (8x4 ft)", "sheets", 18, brand=brand, size="1 mm 8x4 ft", tokens="laminate sunmica mica", reorder=20)
add("Wood & Plywood", "Laminates & veneer", "Natural Wood Veneer (8x4 ft)", "sheets", 18, size="8x4 ft", hsn="4408", tokens="veneer", reorder=10)
add("Wood & Plywood", "Laminates & veneer", "PVC Edge Banding Tape 22 mm", "meter", 18, size="22 mm", tokens="edge band patti", reorder=200)
for t in [30, 32, 35]:
    add("Wood & Plywood", "Doors & frames", f"Flush Door {t} mm (7x3 ft)", "pieces", 18, size=f"{t} mm 7x3 ft", hsn="4418", tokens="flush door darwaja door", core=1 if t == 32 else 0, reorder=5)
for name in ["Solid Wood Panel Door", "WPC Door", "PVC Bathroom Door", "FRP Bathroom Door", "Membrane Door"]:
    add("Wood & Plywood", "Doors & frames", f"{name} (7x3 ft)", "pieces", 18, size="7x3 ft", hsn="4418" if "Wood" in name else "3925", tokens="door darwaja", reorder=5)
for wood in ["Sal Wood", "Teak Wood", "Meranti", "Hardwood", "WPC"]:
    add("Wood & Plywood", "Doors & frames", f"{wood} Door Frame (Chaukhat) 5x2.5 inch", "pieces", 18, size="5x2.5 inch 7 ft", hsn="4418" if wood != "WPC" else "3925", tokens="door frame chaukhat chowkhat", core=1 if wood == "Sal Wood" else 0, reorder=5)
for wood, tok in [("Teak (Sagwan)", "teak sagwan sag"), ("Sal", "sal saal"), ("Pine", "pine chid"), ("Hardwood (Mixed)", "hardwood"), ("Neem", "neem"), ("Babool", "babool kikar"), ("Rubber Wood", "rubber wood"), ("Mango Wood", "mango aam")]:
    add("Wood & Plywood", "Timber", f"{wood} Timber", "cubic feet", 18, grade=wood, hsn="4407", tokens="timber lakdi wood " + tok, core=1 if wood.startswith(("Teak", "Sal", "Hardwood")) else 0, reorder=20)
for name, size in [("Wooden Batten", "2x1 inch"), ("Wooden Batten", "3x2 inch"), ("Wooden Ballies (Eucalyptus)", "3-4 m"), ("Wooden Beading", "1 inch")]:
    add("Wood & Plywood", "Timber", f"{name} {size}", "meter" if "Ballies" not in name else "pieces", 18, size=size, hsn="4407", tokens="batten patti ballies bali wood", core=1 if "Ballies" in name else 0, reorder=50)
for brand, item in [("Pidilite", "Fevicol SH Wood Adhesive"), ("Pidilite", "Fevicol Marine Wood Adhesive"), ("Pidilite", "Fevicol Hi-Per Synthetic Adhesive")]:
    add("Wood & Plywood", "Adhesives", item, "kg", 18, brand="Fevicol", size="1 kg / 5 kg / 20 kg", hsn="3506", tokens="fevicol glue gond adhesive", reorder=10)
add("Wood & Plywood", "Adhesives", "Synthetic Resin Wood Adhesive", "kg", 18, size="1 kg / 5 kg / 20 kg", hsn="3506", tokens="glue gond adhesive", core=1, reorder=10)

# ─────────────────────────────────────────────────────────────────────────────
# PLUMBING — 18%
# ─────────────────────────────────────────────────────────────────────────────
INCH = ['1/2"', '3/4"', '1"', '1-1/4"', '1-1/2"', '2"']
for size in INCH:
    add("Plumbing", "CPVC pipes", f"CPVC Pipe SDR 11 {size} (3 m)", "meter", 18, size=size, grade="SDR 11", hsn="3917", tokens="cpvc pipe hot water pipe paip", core=1 if size in ('1/2"', '3/4"', '1"') else 0, reorder=100)
for brand in ["Astral", "Ashirvad", "Supreme", "Finolex", "Prince", "Apollo Pipes", "Kankai"]:
    for size in ['1/2"', '3/4"', '1"', '1-1/4"']:
        add("Plumbing", "CPVC pipes", f"{brand} CPVC Pipe SDR 11 {size} (3 m)", "meter", 18, brand=brand, size=size, grade="SDR 11", hsn="3917", tokens="cpvc pipe", reorder=100)
for size in INCH + ['2-1/2"', '3"', '4"']:
    add("Plumbing", "UPVC pipes", f"UPVC Pipe Schedule 40 {size} (3 m)", "meter", 18, size=size, grade="SCH 40", hsn="3917", tokens="upvc pipe cold water pipe", core=1 if size in ('1/2"', '3/4"', '1"') else 0, reorder=100)
    add("Plumbing", "UPVC pipes", f"UPVC Pipe Schedule 80 {size} (3 m)", "meter", 18, size=size, grade="SCH 80", hsn="3917", tokens="upvc pipe", reorder=100)
for mm in [40, 50, 75, 110, 160]:
    for t in ["Type A", "Type B"]:
        add("Plumbing", "SWR & drainage", f"PVC SWR Pipe {mm} mm {t} (3 m)", "meter", 18, size=f"{mm} mm", grade=t, hsn="3917", tokens="swr pipe drainage soil waste nali", core=1 if mm in (75, 110) and t == "Type A" else 0, reorder=50)
for brand in ["Supreme", "Finolex", "Prince", "Astral", "Ashirvad"]:
    for mm in [75, 110]:
        add("Plumbing", "SWR & drainage", f"{brand} PVC SWR Pipe {mm} mm (3 m)", "meter", 18, brand=brand, size=f"{mm} mm", hsn="3917", tokens="swr pipe drainage", reorder=50)
for mm in [63, 75, 90, 110, 140, 160]:
    for kg in ["4 kg/cm²", "6 kg/cm²"]:
        add("Plumbing", "PVC pressure pipes", f"PVC Pressure Pipe {mm} mm {kg} (6 m)", "meter", 18, size=f"{mm} mm", grade=kg, hsn="3917", tokens="pvc pipe agriculture borewell casing", reorder=50)
for mm in [20, 25, 32, 40, 50, 63, 75, 90, 110]:
    add("Plumbing", "HDPE & PPR", f"HDPE Pipe {mm} mm PN 6", "meter", 18, size=f"{mm} mm", grade="PN 6", hsn="3917", tokens="hdpe pipe black pipe coil", reorder=100)
for mm in [20, 25, 32, 40, 50, 63]:
    add("Plumbing", "HDPE & PPR", f"PPR Pipe {mm} mm PN 16", "meter", 18, size=f"{mm} mm", grade="PN 16", hsn="3917", tokens="ppr pipe", reorder=100)
for nb in ["15 mm", "20 mm", "25 mm", "32 mm", "40 mm", "50 mm", "65 mm", "80 mm", "100 mm"]:
    for cls in ["B Class (Medium)", "C Class (Heavy)"]:
        add("Plumbing", "GI pipes", f"GI Pipe {nb} {cls} (6 m)", "meter", 18, size=nb, grade=cls, hsn="7306", tokens="gi pipe galvanised pipe", core=1 if nb in ("15 mm", "20 mm", "25 mm") and cls.startswith("B") else 0, reorder=50)
for brand in ["Tata Steel", "Jindal", "APL Apollo", "Surya Roshni"]:
    for nb in ["15 mm", "20 mm", "25 mm"]:
        add("Plumbing", "GI pipes", f"{brand} GI Pipe {nb} B Class (6 m)", "meter", 18, brand=brand, size=nb, grade="B Class", hsn="7306", tokens="gi pipe", reorder=50)

FIT_TOK = "fitting fittings"
for system in ["CPVC", "UPVC"]:
    for fit, tok in [("Elbow 90°", "elbow bend"), ("Tee", "tee"), ("Coupler", "coupler socket"), ("End Cap", "end cap"), ("Union", "union"), ("MTA (Male Threaded Adapter)", "mta adapter"), ("FTA (Female Threaded Adapter)", "fta adapter"), ("Reducer", "reducer"), ("Brass Elbow", "brass elbow"), ("Brass Tee", "brass tee")]:
        for size in ['1/2"', '3/4"', '1"']:
            add("Plumbing", f"{system} fittings", f"{system} {fit} {size}", "pieces", 18, size=size, grade=system, hsn="3917", tokens=FIT_TOK + " " + tok, core=1 if fit in ("Elbow 90°", "Tee", "Coupler") and size in ('1/2"', '3/4"') else 0, reorder=50)
for fit, tok in [("Bend 87.5°", "bend elbow"), ("Single Tee", "tee"), ("Y-Tee", "y tee"), ("Door Bend", "door bend"), ("Coupler", "coupler"), ("Reducer", "reducer"), ("Vent Cowl", "cowl"), ("Pipe Clip", "clip clamp")]:
    for mm in [75, 110]:
        add("Plumbing", "SWR fittings", f"SWR {fit} {mm} mm", "pieces", 18, size=f"{mm} mm", hsn="3917", tokens="swr fitting " + tok, core=1 if fit in ("Bend 87.5°", "Single Tee") else 0, reorder=20)
for fit in ["Elbow", "Tee", "Socket", "Nipple", "Union", "Reducer", "Plug"]:
    for size in ["15 mm", "20 mm", "25 mm"]:
        add("Plumbing", "GI fittings", f"GI {fit} {size}", "pieces", 18, size=size, hsn="7307", tokens="gi fitting " + fit.lower(), reorder=50)
for name, size, tok, core in [
    ("Floor Trap (Nahani Trap)", "110 mm", "nahani trap floor trap", 1), ("P-Trap", "110 mm", "p trap", 1), ("S-Trap", "110 mm", "s trap", 0),
    ("Gully Trap", "110 mm", "gully trap", 0), ("Multi-Floor Trap", "110 mm", "multi floor trap", 0), ("Clean-Out Plug", "110 mm", "clean out", 0),
    ("Stainless Steel Floor Drain Grating", "5 inch", "jali drain cover", 1), ("Rain Water Outlet", "110 mm", "rain water khurra", 0),
    ("Manhole Cover (Cast Iron)", "450 mm", "manhole cover chamber", 0), ("Manhole Cover (FRP/Plastic)", "450x450 mm", "manhole cover", 0),
]:
    add("Plumbing", "Traps & drains", name, "pieces", 18, size=size, hsn="3922" if "Cast Iron" not in name else "7325", tokens=tok, core=core, reorder=20)
for name, tok, core in [
    ("Brass Ball Valve", "ball valve tap", 1), ("PVC Ball Valve", "ball valve", 1), ("Gate Valve (Brass)", "gate valve", 0),
    ("Non-Return Valve (Check Valve)", "nrv check valve", 0), ("Float Valve (Ball Cock)", "float valve ball cock tank", 1),
    ("Foot Valve", "foot valve", 0), ("Concealed Stop Cock", "concealed valve stop cock", 1), ("Angle Valve", "angle valve angle cock", 1),
]:
    for size in ['1/2"', '3/4"', '1"']:
        add("Plumbing", "Valves", f"{name} {size}", "pieces", 18, size=size, hsn="8481", tokens="valve " + tok, core=core if size == '1/2"' else 0, reorder=20)
for name, size, tok, core in [
    ("CPVC Solvent Cement", "118 ml", "solvent cement glue", 1), ("CPVC Solvent Cement", "237 ml", "solvent cement glue", 0), ("UPVC Solvent Cement", "100 ml", "solvent cement", 1),
    ("PVC SWR Solvent Cement", "250 ml", "solvent cement", 1), ("PTFE Thread Seal Tape", "12 mm roll", "teflon tape ptfe", 1), ("Rubber Ring for SWR", "110 mm", "rubber ring", 0),
    ("Lubricant for SWR Rubber Ring", "250 g", "lubricant", 0), ("Plumbing Thread (Linen)", "Standard", "san dhaga thread", 0),
]:
    add("Plumbing", "Plumbing consumables", f"{name} {size}", "pieces", 18, size=size, hsn="3506" if "Solvent" in name else "3919", tokens=tok, core=core, reorder=20)
for litres in [500, 750, 1000, 1500, 2000, 3000, 5000, 10000]:
    add("Plumbing", "Water tanks", f"Triple-Layer Water Storage Tank {litres} L", "pieces", 18, size=f"{litres} L", hsn="3925", tokens="water tank tanki taki sintex", core=1 if litres in (500, 1000, 2000) else 0, reorder=2)
for brand in ["Sintex", "Supreme", "Vectus", "Penguin", "Plasto"]:
    for litres in [500, 1000, 2000]:
        add("Plumbing", "Water tanks", f"{brand} Water Tank {litres} L", "pieces", 18, brand=brand, size=f"{litres} L", hsn="3925", tokens="water tank tanki", reorder=2)
add("Plumbing", "Water tanks", "Loft Water Tank 300 L", "pieces", 18, size="300 L", hsn="3925", tokens="loft tank", reorder=2)
SAN_TOK = "sanitary sanitaryware toilet"
SANITARY = [
    ("Western Commode (Floor-Mounted EWC)", "ewc western commode toilet seat", 1),
    ("Western Commode (Wall-Hung)", "wall hung wc", 0),
    ("One-Piece Western Closet", "one piece wc", 0),
    ("Indian WC (Orissa Pan)", "indian wc orissa pan squatting", 1),
    ("Wash Basin (Wall-Hung)", "wash basin washbasin", 1),
    ("Wash Basin with Pedestal", "wash basin pedestal", 0),
    ("Table-Top Wash Basin", "table top basin", 0),
    ("Urinal", "urinal", 0),
    ("PVC Flush Tank (Cistern)", "flush tank cistern", 1),
    ("Concealed Cistern", "concealed cistern", 0),
    ("WC Seat Cover", "seat cover", 1),
]
for name, tok, core in SANITARY:
    add("Plumbing", "Sanitaryware", name, "pieces", 18, hsn="6910" if "PVC" not in name and "Seat" not in name and "Concealed" not in name else "3922", tokens=SAN_TOK + " " + tok, core=core, reorder=5)
for brand in ["Hindware", "Cera", "Parryware", "Jaquar", "Kohler", "Johnson Pedder", "Somany"]:
    for name in ["Western Commode (Floor-Mounted EWC)", "Wall-Hung Wash Basin", "Indian WC (Orissa Pan)"]:
        add("Plumbing", "Sanitaryware", f"{brand} {name}", "pieces", 18, brand=brand, hsn="6910", tokens=SAN_TOK, reorder=5)
for name, tok in [("Stainless Steel Kitchen Sink Single Bowl 24x18 inch", "kitchen sink ss sink"), ("Stainless Steel Kitchen Sink Double Bowl 37x18 inch", "kitchen sink double"), ("Quartz Kitchen Sink Single Bowl", "quartz sink")]:
    add("Plumbing", "Sanitaryware", name, "pieces", 18, hsn="7324" if "Steel" in name else "6810", tokens=tok, core=1 if "Single Bowl 24x18" in name else 0, reorder=5)
CP = [
    ("Pillar Cock", "pillar cock tap nal", 1), ("Bib Cock", "bib cock tap nal tond", 1), ("2-in-1 Bib Cock", "2 in 1 tap", 0),
    ("Long Body Bib Cock", "long body tap", 0), ("Sink Cock (Wall-Mounted)", "sink cock kitchen tap", 1), ("Angle Cock", "angle cock", 1),
    ("Wall Mixer with Overhead Shower Provision", "wall mixer", 1), ("Overhead Shower 6 inch", "shower overhead", 1), ("Hand Shower", "hand shower", 0),
    ("Health Faucet with Hose", "health faucet jet spray", 1), ("Concealed Diverter", "diverter concealed", 0), ("Basin Mixer", "basin mixer", 0),
    ("Shower Arm", "shower arm", 0), ("Connection Pipe (Braided) 18 inch", "connection pipe", 1), ("Waste Coupling for Basin", "waste coupling", 1),
    ("Bottle Trap", "bottle trap", 0), ("Towel Rod 24 inch", "towel rod", 0), ("Soap Dish", "soap dish", 0),
]
for name, tok, core in CP:
    add("Plumbing", "CP fittings & accessories", name, "pieces", 18, hsn="8481", tokens="cp fitting bathroom fitting " + tok, core=core, reorder=10)
for brand in ["Jaquar", "Cera", "Hindware", "Parryware", "Kohler", "Plumber", "Essess", "Marc", "Kerovit", "Grohe"]:
    for name in ["Pillar Cock", "Bib Cock", "Wall Mixer", "Health Faucet", "Overhead Shower"]:
        add("Plumbing", "CP fittings & accessories", f"{brand} {name}", "pieces", 18, brand=brand, hsn="8481", tokens="cp fitting tap", reorder=10)
for name, tok in [("Openwell Submersible Pump 1 HP", "pump motor"), ("Borewell Submersible Pump 1 HP", "borewell pump motor"), ("Monoblock Water Pump 0.5 HP", "pump motor"), ("Monoblock Water Pump 1 HP", "pump motor"), ("Pressure Booster Pump", "booster pump")]:
    add("Plumbing", "Pumps", name, "pieces", 18, hsn="8413", tokens="water pump motor " + tok, reorder=2)

# ─────────────────────────────────────────────────────────────────────────────
# ELECTRICAL — 18%
# ─────────────────────────────────────────────────────────────────────────────
WIRE_TOK = "wire taar tar cable electrical wire"
SQMM = ["0.75", "1", "1.5", "2.5", "4", "6", "10", "16"]
for s in SQMM:
    for kind in ["FR", "FRLS"]:
        add("Electrical", "House wires", f"Copper House Wire {s} sq mm {kind} (90 m coil)", "meter", 18, grade=kind, size=f"{s} sq mm", hsn="8544", tokens=WIRE_TOK + f" {s} sqmm", core=1 if kind == "FR" and s in ("1", "1.5", "2.5", "4") else 0, reorder=900)
for brand in ["Polycab", "Havells", "Finolex", "KEI", "RR Kabel", "V-Guard", "Anchor by Panasonic", "Great White", "Plaza", "L&T"]:
    for s in ["0.75", "1", "1.5", "2.5", "4", "6"]:
        add("Electrical", "House wires", f"{brand} FR House Wire {s} sq mm (90 m coil)", "meter", 18, brand=brand, grade="FR", size=f"{s} sq mm", hsn="8544", tokens=WIRE_TOK + f" {s} sqmm", reorder=900)
for core_ in ["2 core", "3 core", "4 core"]:
    for s in ["2.5", "4", "6", "10", "16", "25"]:
        for cond in ["Copper", "Aluminium"]:
            add("Electrical", "Power cables", f"Armoured Cable {core_} {s} sq mm {cond}", "meter", 18, grade=cond, size=f"{core_} {s} sq mm", hsn="8544", tokens="armoured cable power cable", reorder=100)
for name, size, tok in [
    ("Flexible Multi-Core Cable", "3 core 1.5 sq mm", "flexible cable"), ("Flexible Multi-Core Cable", "3 core 2.5 sq mm", "flexible cable"),
    ("Submersible Flat Cable", "3 core 2.5 sq mm", "submersible cable flat"), ("Submersible Flat Cable", "3 core 4 sq mm", "submersible cable flat"),
    ("LAN Cable CAT6 (305 m box)", "CAT6", "lan cable network cat6"), ("Coaxial Cable RG6", "RG6", "coaxial tv cable"),
    ("Telephone Cable 2 Pair", "2 pair", "telephone wire"), ("CCTV Cable 3+1", "3+1", "cctv cable"),
    ("GI Earthing Wire 8 SWG", "8 SWG", "earthing wire gi"), ("Copper Earthing Wire 8 SWG", "8 SWG", "earthing wire copper"),
]:
    add("Electrical", "Power cables", f"{name} {size}", "meter" if "Earthing" not in name else "kg", 18, size=size, hsn="8544" if "Earthing" not in name else "7217", tokens=tok, core=1 if "GI Earthing" in name else 0, reorder=100)
for a in [6, 10, 16, 20, 25, 32, 40, 50, 63]:
    add("Electrical", "Switchgear", f"MCB Single Pole {a} A C-Curve", "pieces", 18, grade="SP C-curve", size=f"{a} A", hsn="8536", tokens="mcb breaker trip switch", core=1 if a in (6, 16, 32) else 0, reorder=20)
for a in [16, 32, 40, 63]:
    add("Electrical", "Switchgear", f"MCB Double Pole {a} A C-Curve", "pieces", 18, grade="DP C-curve", size=f"{a} A", hsn="8536", tokens="mcb dp breaker", core=1 if a in (32, 63) else 0, reorder=10)
    add("Electrical", "Switchgear", f"MCB Four Pole (TPN) {a} A C-Curve", "pieces", 18, grade="TPN C-curve", size=f"{a} A", hsn="8536", tokens="mcb tpn breaker", reorder=5)
for a in [25, 40, 63]:
    add("Electrical", "Switchgear", f"RCCB 2 Pole {a} A 30 mA", "pieces", 18, grade="2P 30 mA", size=f"{a} A", hsn="8536", tokens="rccb elcb earth leakage", core=1 if a == 40 else 0, reorder=5)
    add("Electrical", "Switchgear", f"RCCB 4 Pole {a} A 30 mA", "pieces", 18, grade="4P 30 mA", size=f"{a} A", hsn="8536", tokens="rccb elcb", reorder=5)
for a in [32, 63]:
    add("Electrical", "Switchgear", f"Isolator Double Pole {a} A", "pieces", 18, size=f"{a} A", hsn="8536", tokens="isolator main switch", reorder=5)
add("Electrical", "Switchgear", "Changeover Switch 63 A (Single Phase)", "pieces", 18, size="63 A", hsn="8536", tokens="changeover switch inverter", reorder=5)
add("Electrical", "Switchgear", "Main Switch (Rewirable) 32 A", "pieces", 18, size="32 A", hsn="8536", tokens="main switch kitkat fuse", reorder=5)
for ways in [4, 6, 8, 12, 16]:
    add("Electrical", "Distribution boards", f"SPN Distribution Board {ways}-Way (Double Door)", "pieces", 18, grade="SPN", size=f"{ways} way", hsn="8537", tokens="db distribution board mcb box", core=1 if ways in (8, 12) else 0, reorder=5)
for ways in [4, 6, 8]:
    add("Electrical", "Distribution boards", f"TPN Distribution Board {ways}-Way (Double Door)", "pieces", 18, grade="TPN", size=f"{ways} way", hsn="8537", tokens="db tpn distribution board", reorder=3)
for brand in ["Havells", "Legrand", "Schneider Electric", "Siemens", "ABB", "Lauritz Knudsen (L&T)", "Anchor by Panasonic", "Indo Asian", "C&S Electric", "Polycab"]:
    for item in ["MCB SP 16 A", "MCB SP 32 A", "MCB DP 63 A", "RCCB 2P 40 A 30 mA", "SPN DB 8-Way"]:
        add("Electrical", "Switchgear" if "DB" not in item else "Distribution boards", f"{brand} {item}", "pieces", 18, brand=brand, size=item, hsn="8536" if "DB" not in item else "8537", tokens="mcb rccb db", reorder=10)
MOD = [
    ("Modular Switch 6 A One-Way", "switch button", 1), ("Modular Switch 6 A Two-Way", "two way switch", 1), ("Modular Switch 16 A", "16a switch power", 1),
    ("Modular Socket 6 A (3-Pin)", "socket plug point", 1), ("Modular Socket 16 A (6-Pin)", "power socket", 1), ("Modular Universal Socket", "universal socket", 0),
    ("Modular USB Charger Socket", "usb charger", 0), ("Modular Fan Regulator (Step)", "fan regulator", 1), ("Modular Bell Push", "bell push", 0),
    ("Modular Indicator", "indicator", 0), ("Modular TV Socket", "tv socket", 0), ("Modular Telephone/RJ45 Socket", "rj45 lan socket", 0),
    ("Modular Blank Plate", "blank", 0), ("Modular Dimmer", "dimmer", 0), ("Bell (Ding-Dong Chime)", "door bell", 0),
]
for name, tok, core in MOD:
    add("Electrical", "Switches & sockets", name, "pieces", 18, hsn="8536", tokens="modular " + tok, core=core, reorder=50)
for m in [1, 2, 3, 4, 6, 8, 12, 16, 18]:
    add("Electrical", "Switches & sockets", f"Modular Cover Plate {m} Module", "pieces", 18, size=f"{m} module", hsn="3926", tokens="cover plate modular plate", core=1 if m in (2, 4, 6, 8) else 0, reorder=50)
    add("Electrical", "Switches & sockets", f"Modular Metal Box {m} Module", "pieces", 18, size=f"{m} module", hsn="7326", tokens="modular box concealed box gang box", core=1 if m in (2, 4, 6, 8) else 0, reorder=50)
for brand in ["Anchor by Panasonic", "Legrand", "Havells", "Schneider Electric", "GM Modular", "Goldmedal", "Crabtree", "Polycab", "L&T", "North West"]:
    for item in ["Modular Switch 6 A", "Modular Socket 6 A", "Modular Socket 16 A", "Fan Regulator", "Cover Plate 8 Module"]:
        add("Electrical", "Switches & sockets", f"{brand} {item}", "pieces", 18, brand=brand, hsn="8536", tokens="modular switch socket", reorder=50)
for mm in [20, 25, 32]:
    for duty in ["Light", "Medium", "Heavy"]:
        add("Electrical", "Conduits & fittings", f"PVC Conduit Pipe {mm} mm {duty} (3 m)", "meter", 18, grade=duty, size=f"{mm} mm", hsn="3917", tokens="conduit pipe electrical pipe casing", core=1 if mm in (20, 25) and duty == "Medium" else 0, reorder=200)
for name, tok, core in [
    ("Conduit Bend 20 mm", "bend", 1), ("Conduit Bend 25 mm", "bend", 1), ("Junction Box 1-Way", "junction box", 1), ("Junction Box 2-Way", "junction box", 1),
    ("Junction Box 3-Way", "junction box", 0), ("Junction Box 4-Way", "junction box", 0), ("Deep Junction Box (Fan Box)", "fan box", 1), ("Conduit Saddle 20 mm", "saddle clip", 1),
    ("Flexible Conduit 20 mm", "flexible pipe", 0), ("PVC Casing-Capping 25 mm", "casing capping patti", 0), ("Cable Tie 200 mm (pack of 100)", "cable tie", 0),
    ("PVC Insulation Tape", "tape", 1), ("Wall Plug (Gitti) 6 mm (pack of 100)", "gitti plug", 1), ("Fan Hook Rod", "fan rod hook", 0),
]:
    add("Electrical", "Conduits & fittings", name, "pieces" if "Flexible" not in name and "Casing" not in name else "meter", 18, hsn="3917", tokens="conduit " + tok, core=core, reorder=50)
LIGHTS = [
    ("LED Bulb 9 W", "bulb led", 1), ("LED Bulb 12 W", "bulb led", 0), ("LED Batten 20 W (4 ft)", "tube light batten", 1), ("LED Batten 36 W (4 ft)", "tube light", 0),
    ("LED Panel Light 12 W Round (Recessed)", "panel light false ceiling", 1), ("LED Panel Light 15 W Square (Recessed)", "panel light", 0), ("LED Surface Panel 18 W", "surface light", 0),
    ("LED Downlight 6 W", "downlight spot", 0), ("LED Strip Light (5 m)", "strip light", 0), ("LED Flood Light 50 W", "flood light halogen", 0),
    ("LED Flood Light 100 W", "flood light", 0), ("LED Street Light 30 W", "street light", 0), ("Bulkhead Light 12 W", "bulkhead", 0), ("Emergency Light", "emergency light", 0),
]
for name, tok, core in LIGHTS:
    add("Electrical", "Lighting", name, "pieces", 18, hsn="9405", tokens="light " + tok, core=core, reorder=20)
for brand in ["Philips", "Syska", "Havells", "Wipro", "Bajaj", "Crompton", "Orient", "Halonix", "Surya", "Eveready"]:
    for name in ["LED Bulb 9 W", "LED Batten 20 W", "LED Panel 12 W"]:
        add("Electrical", "Lighting", f"{brand} {name}", "pieces", 18, brand=brand, hsn="9405", tokens="light led", reorder=20)
FANS = [("Ceiling Fan 1200 mm", "fan pankha ceiling", 1), ("Ceiling Fan 900 mm", "fan pankha", 0), ("BLDC Ceiling Fan 1200 mm", "bldc fan", 0),
        ("Exhaust Fan 150 mm", "exhaust fan", 1), ("Exhaust Fan 225 mm", "exhaust fan", 0), ("Exhaust Fan 300 mm", "exhaust fan", 0),
        ("Wall Fan 400 mm", "wall fan", 0), ("Pedestal Fan 400 mm", "table fan", 0)]
for name, tok, core in FANS:
    add("Electrical", "Fans", name, "pieces", 18, hsn="8414", tokens=tok, core=core, reorder=5)
for brand in ["Crompton", "Havells", "Orient", "Bajaj", "Usha", "Atomberg", "Polycab", "V-Guard", "Luminous", "Anchor by Panasonic"]:
    for name in ["Ceiling Fan 1200 mm", "Exhaust Fan 150 mm"]:
        add("Electrical", "Fans", f"{brand} {name}", "pieces", 18, brand=brand, hsn="8414", tokens="fan pankha", reorder=5)
for name, unit, tok in [
    ("Copper Bonded Earthing Electrode 3 m", "pieces", "earthing rod electrode"), ("GI Earthing Pipe 2.5 m", "pieces", "earthing pipe"), ("Chemical Earthing Compound (25 kg)", "bags", "earthing powder backfill"),
    ("Earthing Pit Cover (Polyplastic)", "pieces", "earth pit cover"), ("Copper Earthing Strip 25x3 mm", "kg", "earthing strip"), ("GI Earthing Strip 25x3 mm", "kg", "earthing strip"),
    ("Lightning Arrester (ESE)", "pieces", "lightning arrester"), ("Single-Phase Energy Meter", "pieces", "meter bijli meter"), ("Three-Phase Energy Meter", "pieces", "meter"),
    ("Meter Box (Single Phase)", "pieces", "meter box"), ("Inverter Battery 150 Ah", "pieces", "battery inverter"), ("Home Inverter 900 VA", "pieces", "inverter"),
]:
    add("Electrical", "Earthing & power", name, unit, 18, hsn="8535" if "Arrester" in name else ("9028" if "Energy Meter" in name else ("8507" if "Battery" in name else ("8504" if "Inverter" in name else ""))), tokens=tok, core=1 if name.startswith(("Copper Bonded", "Chemical Earthing")) else 0, reorder=5)

# ─────────────────────────────────────────────────────────────────────────────
# TILES & STONE — tiles & polished stone 18%
# ─────────────────────────────────────────────────────────────────────────────
TILE_TOK = "tiles tile farshi farsi flooring"
TILES = [
    ("Vitrified Floor Tile Double Charge", "600x600 mm", "4 pcs = 15.5 sqft", "double charge vitrified", 1),
    ("Vitrified Floor Tile GVT/PGVT Glossy", "600x600 mm", "4 pcs = 15.5 sqft", "gvt pgvt glossy vitrified", 1),
    ("Vitrified Floor Tile GVT/PGVT Glossy", "800x800 mm", "3 pcs = 20.7 sqft", "gvt pgvt vitrified 2x2", 0),
    ("Vitrified Floor Tile GVT/PGVT", "600x1200 mm", "2 pcs = 15.5 sqft", "gvt slab vitrified 2x4", 1),
    ("Vitrified Slab Tile", "800x1600 mm", "2 pcs = 27.6 sqft", "slab tile large", 0),
    ("Vitrified Full Body Tile", "600x600 mm", "4 pcs = 15.5 sqft", "full body vitrified", 0),
    ("Nano Polished Vitrified Tile", "600x600 mm", "4 pcs = 15.5 sqft", "nano vitrified soluble salt", 0),
    ("Wooden Plank Tile", "200x1200 mm", "6 pcs = 15.5 sqft", "wooden tile plank", 0),
    ("Ceramic Floor Tile", "300x300 mm", "11 pcs = 10.7 sqft", "ceramic floor tile", 1),
    ("Ceramic Floor Tile", "400x400 mm", "6 pcs = 10.3 sqft", "ceramic floor tile", 0),
    ("Ceramic Wall Tile", "300x450 mm", "6 pcs = 8.7 sqft", "wall tile dado bathroom kitchen", 1),
    ("Ceramic Wall Tile", "300x600 mm", "5 pcs = 9.7 sqft", "wall tile", 1),
    ("Ceramic Wall Tile", "250x375 mm", "10 pcs = 10 sqft", "wall tile", 0),
    ("Highlighter / Decor Wall Tile", "300x450 mm", "6 pcs = 8.7 sqft", "highlighter decor tile", 0),
    ("Parking Tile (Heavy Duty)", "300x300 mm", "10 pcs = 9.7 sqft", "parking tile anti skid", 1),
    ("Parking Tile (Heavy Duty)", "400x400 mm", "5 pcs = 8.6 sqft", "parking tile", 0),
    ("Anti-Skid Bathroom Floor Tile", "300x300 mm", "11 pcs = 10.7 sqft", "anti skid matt bathroom", 1),
    ("Outdoor / Terrace Tile", "400x400 mm", "5 pcs = 8.6 sqft", "terrace tile outdoor", 0),
    ("Elevation (Exterior Wall) Tile", "300x600 mm", "5 pcs = 9.7 sqft", "elevation tile front", 0),
    ("Step & Riser Tile", "1200x300 mm", "2 pcs = 7.75 sqft", "step tile stair", 0),
    ("Skirting Tile", "100x600 mm", "per box", "skirting", 0),
    ("Glass Mosaic Tile", "300x300 mm sheet", "per box", "mosaic swimming pool", 0),
    ("Swimming Pool Tile", "100x100 mm", "per box", "pool tile", 0),
    ("Cool Roof Tile (White)", "300x300 mm", "per box", "cool roof heat resistant terrace", 0),
]
for name, size, pack, tok, core in TILES:
    add("Tiles & Stone", "Tiles", f"{name} {size}", "boxes", 18, size=f"{size} ({pack})", hsn="6907", tokens=TILE_TOK + " " + tok, core=core, reorder=20)
for brand in ["Kajaria", "Somany", "Johnson (H&R Johnson)", "Nitco", "Orient Bell", "Asian Granito (AGL)", "Simpolo", "Varmora", "Sunheart", "Lavish", "Qutone", "RAK Ceramics", "Cera", "Nexion"]:
    for name, size in [("GVT Floor Tile", "600x600 mm"), ("GVT Floor Tile", "800x800 mm"), ("GVT Slab Tile", "600x1200 mm"), ("Ceramic Wall Tile", "300x450 mm"), ("Parking Tile", "300x300 mm")]:
        add("Tiles & Stone", "Tiles", f"{brand} {name} {size}", "boxes", 18, brand=brand, size=size, hsn="6907", tokens=TILE_TOK, reorder=20)
STONE_TOK = "stone patthar slab"
GRANITE = ["Absolute Black (Jet Black)", "Black Galaxy", "Rajasthan Black", "Tan Brown", "Steel Grey", "Lakha Red", "Imperial Red", "Sadarahalli Grey", "Kashmir White", "P White", "Alaska White", "Cat's Eye", "Ruby Red", "Telephone Black", "Coffee Brown", "Rosy Pink", "Desert Brown", "Crystal Yellow", "Paradiso", "Black Pearl"]
for g in GRANITE:
    add("Tiles & Stone", "Granite", f"{g} Granite Slab (16-18 mm)", "sqft", 18, grade=g, size="16-18 mm", hsn="6802", tokens=STONE_TOK + " granite kitchen platform", core=1 if g in ("Absolute Black (Jet Black)", "Black Galaxy", "Rajasthan Black", "Steel Grey", "Sadarahalli Grey") else 0, reorder=200)
for g in ["Absolute Black (Jet Black)", "Rajasthan Black", "Steel Grey", "Sadarahalli Grey", "Lakha Red"]:
    add("Tiles & Stone", "Granite", f"{g} Granite Tile 600x600 mm", "sqft", 18, grade=g, size="600x600 mm", hsn="6802", tokens=STONE_TOK + " granite tile", reorder=200)
MARBLE = ["Makrana White (Albeta)", "Makrana Dungri", "Rajnagar White", "Ambaji White", "Banswara White", "Morwad White", "Katni Beige", "Udaipur Green", "Jaisalmer Yellow", "Indian Onyx", "Wonder Beige", "Italian Statuario", "Italian Carrara", "Botticino", "Dyna Beige", "Spider Green", "Fantasy Brown"]
for m in MARBLE:
    add("Tiles & Stone", "Marble", f"{m} Marble Slab (16-18 mm)", "sqft", 18, grade=m, size="16-18 mm", hsn="6802", tokens=STONE_TOK + " marble sangmarmar", core=1 if m in ("Rajnagar White", "Ambaji White", "Makrana White (Albeta)") else 0, reorder=200)
OTHER_STONE = [
    ("Kota Stone Green (Polished)", "kota stone kota farshi", 1), ("Kota Stone Brown (Polished)", "kota stone", 0), ("Kota Stone (Rough / Natural)", "kota stone rough", 1),
    ("Shahabad Stone (Polished)", "shahabad stone", 0), ("Shahabad Stone (Rough)", "shahabad stone", 0), ("Tandur Stone Yellow", "tandur stone yellow", 0), ("Tandur Stone Blue", "tandur stone blue", 0),
    ("Dholpur Beige Sandstone", "sandstone dholpur", 0), ("Agra Red Sandstone", "sandstone agra red", 0), ("Jodhpur Pink Sandstone", "sandstone jodhpur", 0),
    ("Mint Sandstone", "sandstone mint gwalior", 0), ("Rainbow Sandstone", "sandstone rainbow", 0), ("Teakwood Sandstone", "sandstone teakwood", 0),
    ("Cuddapah (Kadappa) Black Stone", "cuddapah kadappa kadapa stone", 0), ("Slate Stone (Black/Multicolour)", "slate stone", 0), ("Quartz Stone Slab (Engineered)", "quartz stone engineered kitchen", 0),
    ("Cobble Stone", "cobble stone", 0), ("Natural Stone Cladding (Wall)", "stone cladding wall", 0),
]
for name, tok, core in OTHER_STONE:
    add("Tiles & Stone", "Natural stone", name, "sqft", 18, hsn="6802", tokens=STONE_TOK + " " + tok, core=core, reorder=200)
for name, size, tok in [("Granite Step (Polished, Nosing)", "1200x300 mm", "step stair granite"), ("Kota Stone Step", "1200x300 mm", "step kota"), ("Marble Window Sill", "per running ft", "sill window marble"), ("Granite Kitchen Platform (with Edge Moulding)", "per sqft", "kitchen platform otta")]:
    add("Tiles & Stone", "Stone fabrication", name, "sqft", 18, size=size, hsn="6802", tokens=tok, reorder=50)

# ─────────────────────────────────────────────────────────────────────────────
# PAINTS — 18% (sold by the litre; size = pack)
# ─────────────────────────────────────────────────────────────────────────────
PAINT_TOK = "paint rang colour color"
PAINT_GENERIC = [
    ("Interior Emulsion (Economy)", "interior emulsion economy", 1), ("Interior Emulsion (Premium)", "interior emulsion premium", 1), ("Interior Emulsion (Luxury)", "interior emulsion luxury", 0),
    ("Exterior Emulsion (Economy)", "exterior emulsion", 1), ("Exterior Emulsion (Premium)", "exterior emulsion weather", 1), ("Acrylic Distemper", "distemper chuna paint", 1),
    ("Interior Wall Primer (Water-Based)", "primer wall primer interior", 1), ("Exterior Wall Primer", "primer exterior", 1), ("Cement Primer (Solvent-Based)", "cement primer", 0),
    ("Red Oxide Metal Primer", "red oxide primer metal", 1), ("Zinc Chromate Primer", "zinc primer metal", 0), ("Wood Primer", "wood primer", 0),
    ("Synthetic Enamel Gloss", "enamel oil paint", 1), ("Synthetic Enamel Satin", "enamel satin", 0), ("Aluminium Paint", "aluminium silver paint", 0),
    ("PU Wood Finish (Interior)", "pu polish wood finish", 0), ("Melamine Wood Finish", "melamine polish", 0), ("Wood Varnish", "varnish", 0), ("French Polish", "french polish", 0),
    ("Texture Paint", "texture paint", 0), ("Epoxy Floor Coating", "epoxy floor paint", 0), ("Road Marking Paint", "road marking", 0),
    ("Thinner (General Purpose)", "thinner", 1), ("Mineral Turpentine Oil", "turpentine mto", 0), ("Waterproof Exterior Coating (Elastomeric)", "waterproof paint exterior", 0),
]
for name, tok, core in PAINT_GENERIC:
    for pack in ["1 L", "4 L", "10 L", "20 L"]:
        if name.startswith(("Thinner", "Mineral", "Red Oxide", "Zinc", "Wood Primer", "PU", "Melamine", "Wood Varnish", "French", "Aluminium", "Synthetic")) and pack in ("10 L",):
            continue
        add("Paints", "Paints & primers", f"{name} ({pack})", "liters", 18, size=pack, hsn="3209" if any(k in name for k in ("Emulsion", "Distemper", "Water-Based", "Exterior Wall Primer", "Texture", "Elastomeric")) else "3208", tokens=PAINT_TOK + " " + tok, core=core if pack in ("4 L", "20 L") else 0, reorder=20)
PAINT_BRANDS = {
    "Asian Paints": ["Royale Luxury Emulsion", "Apcolite Premium Emulsion", "Tractor Emulsion", "Tractor Uno Acrylic Distemper", "Apex Weatherproof Emulsion", "Apex Ultima Exterior Emulsion", "Ace Exterior Emulsion", "Apcolite Premium Gloss Enamel", "Interior Wall Primer", "Exterior Wall Primer"],
    "Berger": ["Silk Glamor Luxury Emulsion", "Easy Clean Emulsion", "Bison Emulsion", "Bison Acrylic Distemper", "WeatherCoat Anti Dustt Exterior", "Luxol Hi-Gloss Enamel", "Interior Wall Primer"],
    "Nerolac": ["Impressions Luxury Emulsion", "Beauty Smooth Finish Emulsion", "Excel Exterior Emulsion", "Suraksha Exterior Emulsion", "Synthetic Hi-Gloss Enamel", "Interior Wall Primer"],
    "Dulux": ["Velvet Touch Luxury Emulsion", "Promise Interior Emulsion", "Weathershield Exterior Emulsion", "Promise Exterior Emulsion", "Gloss Enamel", "Interior Wall Primer"],
    "Nippon Paint": ["Interior Luxury Emulsion", "Interior Emulsion", "Weatherbond Exterior Emulsion", "Synthetic Enamel"],
    "Indigo Paints": ["Interior Emulsion", "Exterior Emulsion", "Metallic Emulsion"],
    "JSW Paints": ["Interior Emulsion", "Exterior Emulsion", "Synthetic Enamel"],
    "Birla Opus": ["Interior Luxury Emulsion", "Interior Emulsion", "Exterior Emulsion"],
    "Shalimar Paints": ["Interior Emulsion", "Synthetic Enamel"],
}
for brand, lines in PAINT_BRANDS.items():
    if not lines:
        continue
    for line in lines:
        for pack in ["4 L", "20 L"]:
            add("Paints", "Paints & primers", f"{brand} {line} ({pack})", "liters", 18, brand=brand, size=pack, hsn="3209" if "Enamel" not in line else "3208", tokens=PAINT_TOK + " " + line.lower(), reorder=20)
PUTTY_TOK = "putty putti wall putty"
for size in ["20 kg", "40 kg"]:
    add("Paints", "Wall putty", f"White Cement Based Wall Putty ({size})", "bags", 18, size=size, hsn="3214", tokens=PUTTY_TOK, core=1, reorder=20)
add("Paints", "Wall putty", "Acrylic Wall Putty (Interior) (20 kg)", "kg", 18, size="20 kg", hsn="3214", tokens=PUTTY_TOK + " acrylic", reorder=40)
for brand, line in [("Birla White", "Birla White WallCare"), ("JK Cement", "JK WallMaxX"), ("Asian Paints", "Asian Paints TruCare"), ("Berger", "Berger"), ("Nerolac", "Nerolac")]:
    add("Paints", "Wall putty", f"{line} Wall Putty (40 kg)", "bags", 18, brand=brand, size="40 kg", hsn="3214", tokens=PUTTY_TOK, reorder=20)
for name, unit, size, tok in [
    ("Universal Stainer (Colour Tint)", "pieces", "100 ml", "stainer tint"), ("Paint Roller 9 inch", "pieces", "9 inch", "roller"), ("Paint Roller 4 inch", "pieces", "4 inch", "roller"),
    ("Paint Brush 2 inch", "pieces", "2 inch", "brush"), ("Paint Brush 4 inch", "pieces", "4 inch", "brush"), ("Emery / Sand Paper (Waterproof)", "pieces", "Grit 80-320", "sand paper regmal"),
    ("Masking Tape 1 inch", "pieces", "1 inch", "masking tape"), ("Putty Knife / Scraper", "pieces", "4 inch", "putty blade patti"), ("Wood Filler", "kg", "1 kg", "wood filler"),
]:
    add("Paints", "Painting accessories", name, unit, 18, size=size, hsn="9603" if "Brush" in name or "Roller" in name else "", tokens="painting " + tok, core=1 if any(k in name for k in ("Roller 9", "Brush 4", "Sand Paper")) else 0, reorder=20)

# ─────────────────────────────────────────────────────────────────────────────
# HARDWARE — 18%
# ─────────────────────────────────────────────────────────────────────────────
for inch in ['1"', '1.5"', '2"', '2.5"', '3"', '4"', '5"', '6"']:
    add("Hardware", "Nails & fasteners", f"Wire Nails {inch}", "kg", 18, size=inch, hsn="7317", tokens="nails keel kil khila", core=1 if inch in ('2"', '3"', '4"') else 0, reorder=25)
for inch in ['1"', '1.5"', '2"', '2.5"', '3"']:
    add("Hardware", "Nails & fasteners", f"Concrete Steel Nails {inch}", "kg", 18, size=inch, hsn="7317", tokens="concrete nail steel keel", reorder=10)
for name, size, unit, tok, core in [
    ("Roofing Nails (Umbrella Head)", '2.5"', "kg", "roofing nail", 0), ("Panel Pins", '1"', "kg", "panel pin", 0),
    ("Wood Screws (pack of 100)", "8x25 mm", "pieces", "screw pech", 1), ("Wood Screws (pack of 100)", "8x40 mm", "pieces", "screw pech", 1),
    ("Self-Drilling Roofing Screws with Washer (pack of 100)", "12x50 mm", "pieces", "roofing screw sds", 1), ("Drywall Screws (pack of 100)", "25 mm", "pieces", "drywall screw", 0),
    ("Anchor Fastener (Sleeve Anchor)", "M8x65", "pieces", "anchor fastener", 1), ("Anchor Fastener (Sleeve Anchor)", "M10x75", "pieces", "anchor fastener", 0),
    ("Anchor Fastener (Sleeve Anchor)", "M12x100", "pieces", "anchor fastener", 0), ("Chemical Anchor Capsule", "M12", "pieces", "chemical anchor", 0),
    ("Foundation Bolt (J-Bolt)", "M16x450", "pieces", "j bolt foundation bolt", 0), ("Nut Bolt with Washer (Hex)", "M10x50", "pieces", "nut bolt", 1),
    ("Nut Bolt with Washer (Hex)", "M12x75", "pieces", "nut bolt", 0), ("Nylon Wall Plug (pack of 100)", "8 mm", "pieces", "gitti plug", 1),
    ("Hook / Eye Bolt", "M8", "pieces", "hook bolt", 0), ("Turnbuckle", "M12", "pieces", "turnbuckle", 0), ("Wire Rope Clamp", "8 mm", "pieces", "clamp", 0),
]:
    add("Hardware", "Nails & fasteners", f"{name} {size}", unit, 18, size=size, hsn="7318", tokens=tok, core=core, reorder=20)
DOOR_HW = [
    ("Stainless Steel Butt Hinge 3 inch", "hinge kabja kabza", 1), ("Stainless Steel Butt Hinge 4 inch", "hinge kabja", 1), ("Stainless Steel Butt Hinge 5 inch", "hinge kabja", 0),
    ("Piano Hinge (6 ft)", "piano hinge", 0), ("Auto-Closing Cabinet Hinge (Soft Close)", "cabinet hinge auto hinge", 1), ("Cabinet Hinge (0 Crank)", "cabinet hinge", 0),
    ("Tower Bolt 6 inch", "tower bolt chitkani", 1), ("Tower Bolt 8 inch", "tower bolt", 0), ("Tower Bolt 10 inch", "tower bolt", 0), ("Aldrop 10 inch", "aldrop kundi", 1),
    ("Door Handle (Pull) 6 inch", "handle", 1), ("Door Handle (Pull) 8 inch", "handle", 0), ("Mortise Lock with Handle Set", "mortise lock handle", 1),
    ("Cylindrical Door Lock (Knob)", "knob lock", 0), ("Main Door Lock (Rim/Deadbolt)", "main door lock", 0), ("Padlock 50 mm", "padlock tala kulup", 1),
    ("Padlock 65 mm", "padlock tala", 0), ("Door Stopper (Floor)", "door stopper", 1), ("Magnetic Door Stopper", "magnetic stopper", 0),
    ("Hydraulic Door Closer", "door closer", 0), ("Door Eye (Viewer)", "door eye", 0), ("Door Chain", "door chain", 0), ("Safety Latch", "latch", 0),
    ("Bathroom Latch (Indicator Bolt)", "bathroom latch", 1), ("Window Handle (Aluminium/UPVC)", "window handle", 0), ("Window Stay (Friction Hinge)", "window stay", 0),
    ("Telescopic Drawer Channel 12 inch", "drawer channel slide", 1), ("Telescopic Drawer Channel 18 inch", "drawer channel slide", 0), ("Telescopic Drawer Channel 20 inch", "drawer channel slide", 0),
    ("Cabinet Handle 96 mm", "cabinet handle", 0), ("Magnetic Catch", "magnet catch", 0), ("Wardrobe Lock", "cupboard lock almari", 0),
]
for name, tok, core in DOOR_HW:
    add("Hardware", "Door & window hardware", name, "pieces", 18, hsn="8302" if "Lock" not in name and "Padlock" not in name else "8301", tokens="hardware " + tok, core=core, reorder=20)
for brand in ["Godrej", "Dorset", "Europa", "Hettich", "Ebco", "Hafele", "Ozone", "Link Locks", "Harrison", "Spider"]:
    for name in ["Mortise Lock Set", "Padlock 50 mm", "Soft-Close Cabinet Hinge", "Telescopic Drawer Channel 18 inch", "Hydraulic Door Closer"]:
        add("Hardware", "Door & window hardware", f"{brand} {name}", "pieces", 18, brand=brand, hsn="8302" if "Lock" not in name and "Padlock" not in name else "8301", tokens="hardware", reorder=10)
for name, unit, size, tok, core in [
    ("Barbed Wire (GI)", "kg", "12x14 SWG", "barbed wire kanta taar", 1), ("Chain Link Fencing (GI)", "sqft", "50x50 mm 10 SWG", "chain link fencing jali", 1),
    ("PVC Coated Chain Link Fencing", "sqft", "50x50 mm", "chain link pvc", 0), ("Concertina Coil (Razor Wire)", "pieces", "600 mm dia", "concertina razor wire", 0),
    ("GI Wire", "kg", "10 SWG", "gi wire taar", 0), ("Fencing Pole (RCC)", "pieces", "6 ft", "fencing pole khamba", 0), ("Fencing Angle with Holes", "pieces", "6 ft", "fencing angle", 0),
    ("Mosquito Net Mesh (Aluminium)", "sqft", "Standard", "mosquito jali", 0), ("Plastic Mosquito Net", "sqft", "Standard", "mosquito net", 0),
]:
    add("Hardware", "Wire & fencing", f"{name} {size}", unit, 18, size=size, hsn="7313" if "Barbed" in name else "7314", tokens=tok, core=core, reorder=20)
for name, unit, size, tok, core in [
    ("HDPE Tarpaulin", "pieces", "12x18 ft", "tarpaulin tirpal", 1), ("HDPE Tarpaulin", "pieces", "18x24 ft", "tarpaulin tirpal", 0), ("Polythene Sheet (Curing/DPC) 200 micron", "kg", "200 micron", "polythene plastic sheet curing", 1),
    ("Hessian Cloth (Curing)", "meter", "Standard", "hessian gunny curing", 0), ("Nylon Rope 12 mm", "kg", "12 mm", "rope rassi", 0), ("Plastic Rope (Dori)", "kg", "Standard", "dori rope", 1),
    ("Cement Bag (Empty, Reuse)", "pieces", "Standard", "khali bori", 0), ("PP Woven Sand Bag", "pieces", "Standard", "sand bag", 0),
]:
    add("Hardware", "Site consumables", f"{name} {size}" if size != "Standard" else name, unit, 18, size=size, hsn="3926" if "HDPE" in name or "Polythene" in name else "", tokens=tok, core=core, reorder=10)
for name, tok in [("MS Gate Wheel 4 inch", "gate wheel"), ("Gate Hinge (Heavy)", "gate hinge"), ("Grill Rosettes / Ornamental Castings", "grill design casting"), ("MS Grill Collapsible Gate Fittings Set", "collapsible gate"), ("Rolling Shutter Spring", "shutter spring")]:
    add("Hardware", "Gate & grill fittings", name, "pieces", 18, hsn="7326", tokens=tok, reorder=10)

# ─────────────────────────────────────────────────────────────────────────────
# ROOFING — sheets 18%; clay roof tiles 12%
# ─────────────────────────────────────────────────────────────────────────────
ROOF_TOK = "roofing sheet patra tin shed"
for t in ["0.35 mm", "0.40 mm", "0.45 mm", "0.50 mm"]:
    add("Roofing", "Metal sheets", f"Colour Coated Roofing Sheet (Galvalume) {t}", "sqft", 18, grade="Colour coated", size=t, hsn="7210", tokens=ROOF_TOK + " colour coated ppgi galvalume", core=1 if t in ("0.40 mm", "0.45 mm") else 0, reorder=200)
    add("Roofing", "Metal sheets", f"GI Corrugated Roofing Sheet {t}", "sqft", 18, grade="GI", size=t, hsn="7210", tokens=ROOF_TOK + " gi corrugated", core=1 if t == "0.45 mm" else 0, reorder=200)
for brand, line in [("Tata BlueScope", "Durashine"), ("JSW Steel", "Colouron+"), ("AM/NS India", "Colour Coated"), ("Jindal", "Colour Coated"), ("Everest", "Metal Roofing")]:
    for t in ["0.40 mm", "0.45 mm", "0.50 mm"]:
        add("Roofing", "Metal sheets", f"{brand} {line} Roofing Sheet {t}", "sqft", 18, brand=brand, size=t, hsn="7210", tokens=ROOF_TOK, reorder=200)
for ft in [6, 8, 10, 12]:
    add("Roofing", "Cement sheets", f"Fibre Cement Roofing Sheet (Corrugated) {ft} ft", "pieces", 18, size=f"{ft} ft", hsn="6811", tokens=ROOF_TOK + " cement sheet ac sheet asbestos patra", core=1 if ft in (8, 10) else 0, reorder=20)
for brand in ["Everest", "Visaka", "HIL Charminar", "Ramco Hilux"]:
    for ft in [8, 10]:
        add("Roofing", "Cement sheets", f"{brand} Fibre Cement Roofing Sheet {ft} ft", "pieces", 18, brand=brand, size=f"{ft} ft", hsn="6811", tokens=ROOF_TOK + " cement sheet", reorder=20)
for name, size, unit, hsn, gst, tok, core in [
    ("Polycarbonate Multiwall Sheet", "4 mm", "sqft", "3920", 18, "polycarbonate sheet transparent", 0), ("Polycarbonate Multiwall Sheet", "6 mm", "sqft", "3920", 18, "polycarbonate sheet", 0),
    ("Polycarbonate Solid Sheet", "2 mm", "sqft", "3920", 18, "polycarbonate solid", 0), ("Polycarbonate Solid Sheet", "3 mm", "sqft", "3920", 18, "polycarbonate solid", 0),
    ("FRP Translucent Roofing Sheet", "1.5 mm", "sqft", "3921", 18, "frp sheet transparent fibre", 1), ("PVC Roofing Sheet (Corrugated)", "2 mm", "sqft", "3921", 18, "pvc roofing sheet", 0),
    ("Mangalore Roof Tile (Clay)", "Standard", "pieces", "6905", 12, "mangalore tile kaul kaula naliya", 1), ("Clay Ridge Tile", "Standard", "pieces", "6905", 12, "ridge tile", 0),
    ("Clay Ceiling Tile", "Standard", "pieces", "6905", 12, "ceiling tile", 0), ("Roof Shingles (Asphalt)", "Standard", "sqft", "6807", 18, "shingles", 0),
    ("PUF Insulated Roof Panel", "30 mm", "sqft", "7308", 18, "puf panel sandwich", 0), ("PUF Insulated Roof Panel", "50 mm", "sqft", "7308", 18, "puf panel sandwich", 0),
    ("Turbo Roof Ventilator", "24 inch", "pieces", "8414", 18, "turbo ventilator air ventilator", 1), ("Ridge Cap (Colour Coated)", "Standard", "meter", "7210", 18, "ridge cap", 1),
    ("Roof Gutter (PVC)", "Standard", "meter", "3925", 18, "gutter rain gutter", 0), ("Roof Gutter (Metal)", "Standard", "meter", "7308", 18, "gutter", 0),
    ("C Purlin (GI)", "100x50 mm", "kg", "7216", 18, "purlin", 0), ("Z Purlin (GI)", "150x60 mm", "kg", "7216", 18, "purlin", 0),
    ("Roofing Underlay / Insulation (Bubble Foil)", "Standard", "sqft", "3921", 18, "insulation bubble foil", 0), ("Bitumen Washer", "Standard", "pieces", "4016", 18, "washer", 0),
]:
    add("Roofing", "Roofing accessories" if unit != "sqft" or "Panel" in name else "Sheets & tiles", f"{name} {size}" if size != "Standard" else name, unit, gst, size=size if size != "Standard" else "", hsn=hsn, tokens=ROOF_TOK + " " + tok, core=core, reorder=20)

# ─────────────────────────────────────────────────────────────────────────────
# GLASS & ALUMINIUM — 18%
# ─────────────────────────────────────────────────────────────────────────────
GLASS_TOK = "glass kaanch kanch kach"
for t in [3.5, 4, 5, 6, 8, 10, 12]:
    tt = f"{t:g} mm"
    add("Glass & Aluminium", "Glass", f"Clear Float Glass {tt}", "sqft", 18, size=tt, hsn="7005", tokens=GLASS_TOK + " clear plain", core=1 if t in (4, 5, 6) else 0, reorder=100)
for t in [5, 6, 8, 10, 12]:
    add("Glass & Aluminium", "Glass", f"Toughened Glass {t} mm", "sqft", 18, size=f"{t} mm", hsn="7007", tokens=GLASS_TOK + " toughened tempered", core=1 if t in (8, 10, 12) else 0, reorder=50)
for t in ["6.38 mm", "8.38 mm", "10.38 mm", "12.38 mm"]:
    add("Glass & Aluminium", "Glass", f"Laminated Glass {t}", "sqft", 18, size=t, hsn="7007", tokens=GLASS_TOK + " laminated safety", reorder=50)
for name, t, hsn, tok, core in [
    ("Frosted Glass", "5 mm", "7005", "frosted bathroom", 1), ("Frosted Glass", "4 mm", "7005", "frosted", 0), ("Tinted Glass Bronze", "5 mm", "7005", "tinted bronze", 0),
    ("Tinted Glass Green", "5 mm", "7005", "tinted green", 0), ("Tinted Glass Grey", "5 mm", "7005", "tinted grey", 0), ("Reflective Glass", "6 mm", "7005", "reflective sun control", 0),
    ("Mirror", "4 mm", "7009", "mirror aaina sheesha", 1), ("Mirror", "5 mm", "7009", "mirror aaina", 0), ("Fluted / Pattern Glass", "5 mm", "7003", "fluted pattern design", 0),
    ("Back-Painted (Lacquered) Glass", "5 mm", "7005", "lacobel back painted", 0), ("Wired Glass", "6 mm", "7003", "wired glass", 0),
    ("Double Glazed Unit (DGU)", "24 mm", "7008", "dgu double glazed insulated", 0), ("Glass Block (Brick)", "190x190x80 mm", "7016", "glass block glass brick", 0),
]:
    add("Glass & Aluminium", "Glass", f"{name} {t}", "sqft" if "Block" not in name else "pieces", 18, size=t, hsn=hsn, tokens=GLASS_TOK + " " + tok, core=core, reorder=50)
for brand in ["Saint-Gobain", "AIS (Asahi India Glass)", "Gold Plus", "Sejal Glass"]:
    for name in ["Clear Float Glass 5 mm", "Clear Float Glass 6 mm", "Toughened Glass 10 mm", "Mirror 4 mm"]:
        add("Glass & Aluminium", "Glass", f"{brand} {name}", "sqft", 18, brand=brand, hsn="7005" if "Float" in name else ("7007" if "Tough" in name else "7009"), tokens=GLASS_TOK, reorder=50)
ALU_TOK = "aluminium aluminum section window"
for name, tok, core in [
    ("Aluminium Domal Sliding Window Section (2-Track)", "domal 2 track sliding", 1), ("Aluminium Domal Sliding Window Section (3-Track)", "domal 3 track sliding", 1),
    ("Aluminium Sliding Window Section (Mini/Regular)", "sliding section", 0), ("Aluminium Casement Window Section", "casement", 0),
    ("Aluminium Partition Section (Office)", "partition section", 1), ("Aluminium Box Section 1x2 inch", "box section", 0), ("Aluminium Angle 1x1 inch", "angle", 0),
    ("Aluminium Channel (Glass Fixing)", "channel", 0), ("Aluminium Flat 1 inch", "flat", 0), ("Aluminium Tube (Round)", "tube pipe", 0),
    ("Aluminium Sheet 1 mm", "sheet", 0), ("Aluminium Chequered Sheet 2 mm", "chequered sheet", 0), ("Aluminium Door Section", "door section", 0),
]:
    add("Glass & Aluminium", "Aluminium sections", name, "kg", 18, hsn="7604" if "Sheet" not in name else "7606", tokens=ALU_TOK + " " + tok, core=core, reorder=50)
for brand in ["Jindal Aluminium", "Hindalco", "Banco"]:
    for name in ["Domal Sliding Window Section (2-Track)", "Domal Sliding Window Section (3-Track)", "Partition Section"]:
        add("Glass & Aluminium", "Aluminium sections", f"{brand} {name}", "kg", 18, brand=brand, hsn="7604", tokens=ALU_TOK, reorder=50)
for t in ["3 mm", "4 mm"]:
    add("Glass & Aluminium", "ACP & cladding", f"Aluminium Composite Panel (ACP) {t}", "sqft", 18, size=t, hsn="7606", tokens="acp sheet cladding elevation", core=1 if t == "4 mm" else 0, reorder=100)
for brand in ["Aludecor", "Alstrong", "Eurobond", "Viva Composite", "Alucobond"]:
    add("Glass & Aluminium", "ACP & cladding", f"{brand} ACP Sheet 4 mm", "sqft", 18, brand=brand, size="4 mm", hsn="7606", tokens="acp sheet", reorder=100)
for name, unit, tok, core in [
    ("UPVC Sliding Window", "sqft", "upvc window", 0), ("UPVC Casement Window", "sqft", "upvc window", 0), ("Aluminium Sliding Window (Fabricated, with Glass)", "sqft", "aluminium window fitted", 1),
    ("Aluminium Partition with Glass (Fabricated)", "sqft", "partition office cabin", 0), ("Shower Glass Partition (Toughened, Fitted)", "sqft", "shower partition", 0),
    ("Glass Railing (Toughened, Fitted)", "sqft", "glass railing", 0), ("Window Rubber Gasket", "meter", "gasket rubber beading", 1), ("Window Wool Pile (Weather Strip)", "meter", "wool pile brush", 0),
    ("Sliding Window Roller", "pieces", "roller window", 1), ("Window Lock (Sliding)", "pieces", "window lock", 1), ("Glass Patch Fitting Set (Toughened Door)", "pieces", "patch fitting", 0),
    ("Floor Spring (Glass Door)", "pieces", "floor spring", 0), ("Spider Fitting (Glazing)", "pieces", "spider fitting", 0), ("Glass Door Handle (SS, 12 inch)", "pieces", "glass door handle", 0),
]:
    add("Glass & Aluminium", "Windows & fittings", name, unit, 18, hsn="3925" if "UPVC" in name else ("7610" if unit == "sqft" else "8302"), tokens=tok, core=core, reorder=20)

# ─────────────────────────────────────────────────────────────────────────────
# TOOLS & SAFETY
# ─────────────────────────────────────────────────────────────────────────────
PPE = [
    ("Safety Helmet (ISI)", "6506", 18, "helmet topi safety", 1), ("Safety Shoes (Steel Toe)", "6403", 5, "safety shoes boot", 1), ("Gumboots (PVC)", "6401", 5, "gumboot boot rain", 0),
    ("Cotton Knitted Gloves", "6116", 5, "gloves hand gloves", 1), ("Rubber Hand Gloves", "4015", 18, "rubber gloves", 1), ("Cut-Resistant Gloves", "6116", 5, "cut resistant gloves", 0),
    ("Leather Welding Gloves", "4203", 18, "welding gloves", 0), ("Safety Goggles", "9004", 18, "goggles chasma", 1), ("Welding Shield / Face Shield", "9004", 18, "welding shield face shield", 0),
    ("Ear Plugs (pair)", "3926", 18, "ear plug", 0), ("Dust Mask N95", "6307", 5, "mask n95 dust mask", 1), ("Reflective Safety Jacket", "6211", 5, "reflective jacket vest", 1),
    ("Full Body Safety Harness (Double Lanyard)", "6307", 18, "safety belt harness", 1), ("Safety Net (Fall Protection)", "5608", 18, "safety net jali", 0), ("Barricade Tape (Caution, 300 m)", "3919", 18, "barricade tape caution", 1),
    ("Traffic Cone 750 mm", "3926", 18, "cone", 0), ("Fire Extinguisher ABC 4 kg", "8424", 18, "fire extinguisher", 1), ("Fire Extinguisher CO2 4.5 kg", "8424", 18, "fire extinguisher co2", 0),
    ("First-Aid Kit (Site)", "3006", 12, "first aid", 1), ("Safety Signage Board", "4911", 18, "safety sign board", 0), ("Raincoat", "6201", 5, "raincoat", 0),
]
for name, hsn, gst, tok, core in PPE:
    add("Tools & Safety", "Safety (PPE)", name, "pieces" if "Net" not in name else "sqft", gst, hsn=hsn, tokens="safety ppe " + tok, core=core, reorder=20)
for brand in ["Karam", "Udyogi", "3M", "Honeywell", "Allen Cooper", "Hillson", "Acme", "Bata Industrials"]:
    for name in ["Safety Helmet", "Safety Shoes", "Full Body Harness", "Safety Goggles"]:
        if brand in ("Allen Cooper", "Hillson", "Acme", "Bata Industrials") and name != "Safety Shoes":
            continue
        add("Tools & Safety", "Safety (PPE)", f"{brand} {name}", "pieces", 5 if name == "Safety Shoes" else 18, brand=brand, hsn="6403" if name == "Safety Shoes" else ("6506" if "Helmet" in name else ("9004" if "Goggles" in name else "6307")), tokens="safety ppe", reorder=10)
HAND = [
    ("Brick Trowel", "trowel karni thapi", 1), ("Plaster Trowel (Steel Float)", "trowel plaster karni thapi", 1), ("Wooden Float (Gurmala)", "float gurmala", 1), ("Notched Trowel (Tile)", "notched trowel tile", 1),
    ("Spade (Phawda)", "spade phawda fawda", 1), ("Shovel", "shovel belcha", 1), ("Pickaxe (Gainti)", "pickaxe gainti kudal", 1), ("Crowbar (Sabbal)", "crowbar sabbal", 1),
    ("Claw Hammer", "hammer hathoda", 1), ("Sledge Hammer 5 lb", "sledge hammer ghan", 1), ("Club Hammer 2 lb", "hammer", 0), ("Rubber Mallet", "rubber hammer mallet", 1),
    ("Cold Chisel 12 inch", "chisel chheni", 1), ("Wood Chisel Set", "chisel", 0), ("Measuring Tape 5 m", "measuring tape inch tape", 1), ("Measuring Tape 30 m (Fibre)", "measuring tape", 1),
    ("Spirit Level 24 inch", "spirit level level", 1), ("Water Level Pipe (Transparent)", "water level pipe level", 1), ("Plumb Bob (Sahul)", "plumb bob sahul ole", 1),
    ("Mason Line Thread (Dori)", "dori line thread sutli", 1), ("Mason Square (Gunia)", "square gunia", 1), ("Iron Pan (Ghamela / Tasla)", "ghamela tasla tagari pan", 1),
    ("Wheelbarrow", "wheelbarrow trolley", 1), ("Plastic Bucket 15 L", "bucket balti", 1), ("Sieve / Sand Screen (Channi)", "sieve channi jali sand screen", 1),
    ("Hacksaw Frame with Blade", "hacksaw", 1), ("Hand Saw 18 inch", "saw aari", 0), ("Pliers 8 inch", "pliers plas", 1), ("Screwdriver Set", "screwdriver pechkas", 1),
    ("Adjustable Wrench 10 inch", "wrench pana", 1), ("Pipe Wrench 14 inch", "pipe wrench", 1), ("Spanner Set", "spanner pana", 0), ("Bar Bending Tool (Rod Bender)", "rod bender bar bending", 1),
    ("Rebar Cutter (Manual)", "rod cutter", 0), ("Tile Cutter (Manual) 600 mm", "tile cutter", 1), ("Caulking Gun", "silicone gun", 1), ("Grout Float", "grout float", 0),
    ("Aluminium Straight Edge 8 ft (Patti)", "aluminium patti straight edge", 1), ("Aluminium Ladder 6 ft", "ladder sidi", 1), ("Aluminium Ladder 10 ft", "ladder sidi", 0),
    ("Concrete Cube Mould 150 mm", "cube mould test", 0), ("Slump Cone Test Set", "slump cone", 0), ("Tile Levelling System (Clips & Wedges)", "tile levelling clips", 0),
]
for name, tok, core in HAND:
    add("Tools & Safety", "Hand tools", name, "pieces", 18, hsn="8205", tokens="tool " + tok, core=core, reorder=5)
POWER = [
    ("Drill Machine 13 mm", "drill machine", 1), ("Rotary Hammer Drill 26 mm", "hammer drill breaker", 1), ("Demolition Hammer (Breaker) 10 kg", "breaker demolition hammer", 0),
    ("Angle Grinder 4 inch", "grinder", 1), ("Marble Cutter 4 inch", "marble cutter tile cutter", 1), ("Circular Saw 7 inch", "circular saw wood cutter", 0),
    ("Jigsaw", "jigsaw", 0), ("Chop Saw 14 inch (Metal Cutter)", "chop saw cut off", 0), ("Electric Planer", "planer randa", 0),
    ("Heat Gun", "heat gun", 0), ("Concrete Needle Vibrator (with Motor)", "vibrator needle concrete", 1), ("Concrete Mixer (One Bag, Diesel/Electric)", "mixer machine concrete", 0),
    ("Plate Compactor", "compactor", 0), ("Welding Machine (Inverter) 200 A", "welding machine", 0), ("Wall Chaser (Groove Cutter)", "wall chaser groove", 0),
    ("Cordless Drill Driver", "cordless drill", 0), ("Bar Bending Machine", "bar bending machine", 0), ("Bar Cutting Machine", "bar cutting machine", 0),
]
for name, tok, core in POWER:
    add("Tools & Safety", "Power tools & machines", name, "pieces", 18, hsn="8467" if "Mixer" not in name and "Compactor" not in name and "Welding" not in name and "Bar " not in name else ("8474" if "Mixer" in name else ("8515" if "Welding" in name else "8462" if "Bar " in name else "8430")), tokens="power tool machine " + tok, core=core, reorder=2)
for brand in ["Bosch", "Makita", "DeWalt", "Stanley", "Black+Decker", "Hitachi (HiKOKI)", "Ralli Wolf", "Ingco", "Dongcheng", "KPT"]:
    for name in ["Drill Machine 13 mm", "Angle Grinder 4 inch", "Rotary Hammer 26 mm", "Marble Cutter 4 inch"]:
        add("Tools & Safety", "Power tools & machines", f"{brand} {name}", "pieces", 18, brand=brand, hsn="8467", tokens="power tool", reorder=2)
for brand in ["Stanley", "Taparia", "Jhalani", "Freemans", "Eastman", "Venus"]:
    for name in ["Measuring Tape 5 m", "Screwdriver Set", "Pliers 8 inch", "Spirit Level 24 inch"]:
        add("Tools & Safety", "Hand tools", f"{brand} {name}", "pieces", 18, brand=brand, hsn="8205", tokens="tool", reorder=5)
CONS = [
    ("Metal Cutting Disc 4 inch", "cutting wheel disc", 1), ("Marble/Tile Cutting Blade 4 inch (Diamond)", "diamond blade marble blade", 1), ("Grinding Wheel 4 inch", "grinding wheel", 1),
    ("Diamond Blade 7 inch", "diamond blade", 0), ("Diamond Blade 14 inch", "diamond blade", 0), ("Chop Saw Wheel 14 inch", "cut off wheel", 0),
    ("SDS Plus Drill Bit 6 mm", "drill bit", 1), ("SDS Plus Drill Bit 8 mm", "drill bit", 1), ("SDS Plus Drill Bit 10 mm", "drill bit", 1), ("SDS Plus Drill Bit 12 mm", "drill bit", 0),
    ("Masonry Drill Bit Set", "drill bit set", 0), ("HSS Drill Bit Set (Metal)", "drill bit metal", 0), ("Hole Saw Set", "hole saw", 0), ("Flat Chisel (SDS)", "chisel bit", 0),
    ("Welding Electrodes 2.5 mm (pack)", "welding rod electrode", 1), ("Welding Electrodes 3.15 mm (pack)", "welding rod", 0), ("Hacksaw Blade (pack of 10)", "hacksaw blade", 1),
    ("Wire Brush", "wire brush", 1), ("Flap Disc 4 inch", "flap disc", 0), ("Concrete Polishing Pad Set", "polishing pad", 0),
]
for name, tok, core in CONS:
    add("Tools & Safety", "Tool consumables", name, "pieces", 18, hsn="6804" if any(k in name for k in ("Disc", "Wheel", "Pad")) else ("8207" if any(k in name for k in ("Bit", "Saw", "Chisel", "Blade")) else ("8311" if "Electrode" in name else "9603")), tokens=tok, core=core, reorder=20)

# ─────────────────────────────────────────────────────────────────────────────
# Final grouping: split broad subcategories so every category browses cleanly
# (the app's "Add from catalogue" screen lists products by category, then subcategory)
# ─────────────────────────────────────────────────────────────────────────────
def refine(r):
    cat, name = r["category"], r["name"].lower()
    has = lambda *words: any(w in name for w in words)
    if cat == "Paints" and r["subcategory"] == "Paints & primers":
        if has("thinner", "turpentine"):
            return "Thinners & solvents"
        if has("primer"):
            return "Primers"
        if has("distemper"):
            return "Distempers"
        if has("enamel", "aluminium paint"):
            return "Enamels & metal paints"
        if has("wood finish", "varnish", "polish"):
            return "Wood finishes"
        if has("texture", "epoxy floor", "road marking", "elastomeric", "metallic"):
            return "Speciality coatings"
        if has("exterior", "weather", "apex", "ace ", "suraksha", "excel", "walmasta"):
            return "Exterior emulsions"
        return "Interior emulsions"
    if cat == "Tiles & Stone" and r["subcategory"] == "Tiles":
        if has("parking", "outdoor", "terrace", "cool roof", "elevation"):
            return "Parking & outdoor tiles"
        if has("wall tile", "highlighter"):
            return "Wall tiles"
        if has("mosaic", "pool", "step", "skirting", "wooden plank"):
            return "Speciality tiles"
        if has("ceramic floor", "anti-skid"):
            return "Ceramic floor tiles"
        return "Vitrified tiles"
    if cat == "Roofing":
        if has("polycarbonate", "frp", "pvc roofing"):
            return "Polycarbonate & FRP sheets"
        if has("mangalore", "clay ridge", "clay ceiling", "shingles"):
            return "Roof tiles & shingles"
        if has("puf", "underlay", "insulation"):
            return "Insulated panels & underlay"
        if r["subcategory"] in ("Sheets & tiles",):
            return "Roofing accessories"
    if cat == "Electrical":
        if has("earthing", "lightning"):
            return "Earthing & lightning protection"
        if has("energy meter", "meter box", "inverter", "battery"):
            return "Meters & power backup"
    if cat == "Plumbing" and has("kitchen sink"):
        return "Kitchen sinks"
    return r["subcategory"]


for r in rows:
    r["subcategory"] = refine(r)

# ─────────────────────────────────────────────────────────────────────────────
with open(sys.argv[1], "w", newline="", encoding="utf-8") as f:
    w = csv.DictWriter(f, fieldnames=["masterSku", "name", "category", "subcategory", "brand", "grade", "size", "unit", "price", "gstRate", "hsn", "qtyOnHand", "reorderLevel", "searchTokens", "core"])
    w.writeheader()
    for r in rows:
        w.writerow(r)

from collections import Counter
c = Counter(r["category"] for r in rows)
core = Counter(r["category"] for r in rows if r["core"])
print("TOTAL", len(rows), "core", sum(core.values()))
for cat in CATEGORIES:
    print(f"  {cat:20s} {c[cat]:5d}  core {core[cat]:4d}")
print("brands", len({r['brand'] for r in rows if r['brand']}))
