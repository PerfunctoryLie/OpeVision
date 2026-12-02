"""SKU-scoped supplier inspection, delivery and comparable price observations."""
from datetime import date as Day, timedelta
from math import erfc, sqrt
from statistics import mean, variance
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, ValidationError, model_validator
from psycopg.types.json import Jsonb
from scipy.special import betaincc, betaincinv, stdtr

from . import connections, domain
from .source_mapping import translate

router = APIRouter(prefix="/api/supplier-analysis")
Count = Annotated[int, Field(ge=0, le=10_000_000, strict=True)]
Days = Annotated[float, Field(ge=0, le=3650, strict=True, allow_inf_nan=False)]
Price = Annotated[float, Field(gt=0, le=1_000_000_000, strict=True, allow_inf_nan=False)]
Id = Annotated[str, Field(min_length=1, max_length=120)]


class Observation(BaseModel):
    date: Day
    tested: Count | None = None
    passed: Count | None = None
    lead_days: Days | None = None
    promised_days: Days | None = None
    material_price: Price | None = None
    quote_price: Price | None = None

    @model_validator(mode="after")
    def validate_sample(self):
        pairs = [(self.tested, self.passed), (self.lead_days, self.promised_days),
                 (self.material_price, self.quote_price)]
        if self.date > Day.today() or not any(a is not None for a, _ in pairs):
            raise ValueError("Supply a past or present observation with measurements")
        if any((a is None) != (b is None) for a, b in pairs):
            raise ValueError("Complete both fields in each measurement pair")
        if self.tested is not None and (self.tested == 0 or self.passed > self.tested):
            raise ValueError("Passed must be between zero and the positive inspected count")
        return self


class Series(BaseModel):
    sku: Id
    supplier_id: Id
    currency: str = Field(pattern="^[A-Z]{3}$")
    rows: list[Observation] = Field(max_length=500)


class Edit(Series):
    revision: int = Field(ge=0, strict=True)


def initialize():
    with domain.connect("supply") as db:
        db.execute("""CREATE TABLE IF NOT EXISTS supplier_observation_sets (
            sku text REFERENCES products, supplier_id text REFERENCES locations,
            currency text NOT NULL, observations jsonb NOT NULL, revision integer NOT NULL,
            PRIMARY KEY (sku,supplier_id))""")


def example_series(sku, names):
    # Isolated examples reproduce the prototype's inspected totals and six deliveries.
    evidence = [("SUP-01", "大埔 · 青峰制品", 400, [395,396,394,397,393,396], [12,14,13,16,14,15], 15, 32.4),
                ("SUP-02", "沙田 · 朗晴实业", 300, [291,292,290,294,288,291], [16,18,20,17,19,18], 18, 30.8)]
    result = {}
    for sid, name, inspected, passed, leads, promised, base in evidence:
        if names.get(sid) != name:
            continue
        rows = [Observation(date=Day.today()-timedelta(days=7*(5-i)), tested=inspected, passed=passed[i],
                            lead_days=leads[i], promised_days=promised, material_price=17+i,
                            quote_price=round(base+offset, 2))
                for i, offset in enumerate([-.9,-.8,0,.3,.5,1.2])]
        result[sid] = Series(sku=sku, supplier_id=sid, currency="HKD", rows=rows)
    return result


def recent(series):
    cutoff = Day.today() - timedelta(days=89)
    return sorted((row for row in series.rows if row.date >= cutoff), key=lambda r:r.date)


def summary(rows):
    tested = sum(r.tested or 0 for r in rows)
    passed = sum(r.passed or 0 for r in rows)
    delivery = [r for r in rows if r.lead_days is not None]
    on_time = sum(r.lead_days <= r.promised_days for r in delivery)
    return dict(tested=tested, passed=passed, rejected=tested-passed, pass_rate=passed/tested if tested else None,
                deliveries=len(delivery), on_time=on_time, on_time_rate=on_time/len(delivery) if delivery else None,
                mean_lead_days=mean(r.lead_days for r in delivery) if delivery else None)


def statistics(a, b):
    one, two = summary(a), summary(b)
    result = {"z":None, "t":None, "bayes":None, "regression":None}
    n, m = one["tested"], two["tested"]
    if n and m:
        pool = (one["passed"] + two["passed"])/(n+m)
        diff = one["pass_rate"] - two["pass_rate"]
        # Both expected cell counts in each independent group must reach five.
        if min(n, m)*min(pool, 1-pool) >= 5 - 1e-10:
            z = diff / sqrt(pool*(1-pool)*(1/n+1/m))
            result["z"] = dict(z=z, difference=diff, p=erfc(abs(z)/sqrt(2)), n=[n,m])
    x, y = ([r.lead_days for r in sample if r.lead_days is not None] for sample in (a,b))
    if len(x) >= 2 and len(y) >= 2:
        vx, vy = variance(x)/len(x), variance(y)/len(y)
        if vx+vy > 0:
            diff = mean(x)-mean(y)
            statistic = diff/sqrt(vx+vy)
            df = (vx+vy)**2/(vx**2/(len(x)-1)+vy**2/(len(y)-1))
            result["t"] = dict(t=statistic, df=df, difference=diff, p=float(2*stdtr(df,-abs(statistic))),
                               n=[len(x),len(y)])
    if n:
        alpha, beta = 1+one["passed"], 1+one["rejected"]
        result["bayes"] = dict(alpha=alpha,beta=beta,mean=alpha/(alpha+beta),
                               interval=[float(betaincinv(alpha,beta,p)) for p in (.025,.975)],
                               threshold_probability=float(betaincc(alpha,beta,.98)))
    pairs = [(r.material_price, r.quote_price) for r in a if r.material_price is not None]
    if len(pairs) >= 3:
        x, y = zip(*pairs)
        xm, ym = mean(x), mean(y)
        xx, yy = sum((v-xm)**2 for v in x), sum((v-ym)**2 for v in y)
        if xx > 0:
            xy = sum((i-xm)*(j-ym) for i,j in pairs)
            slope = xy/xx
            result["regression"] = dict(n=len(x), slope=slope, intercept=ym-slope*xm,
                                        r2=min(1.,xy**2/(xx*yy)) if yy > 0 else None)
    return result


def parse_external_sets(raw, catalog):
    suppliers = {row["id"] for row in catalog["locations"] if row["kind"] == "supplier"}
    skus = {row["sku"] for row in catalog["products"]}
    try:
        records = raw.get("supplier_observations", [])
        if not isinstance(records, list):
            raise ValueError
        sets = {}
        for record in records:
            group = Series.model_validate(record)
            key = group.sku,group.supplier_id
            if group.sku not in skus or group.supplier_id not in suppliers or key in sets:
                raise ValueError
            sets[key] = group
        return sets
    except (ValidationError, ValueError):
        raise HTTPException(502,"供应商观察数据格式错误 / Invalid supplier_observations") from None


def external_series(config, sku):
    raw = translate(connections.fetch(connections.endpoint(config)),config.get("mapping"))
    catalog = connections.validated("supply",raw)
    names = {row["id"]:row["name"] for row in catalog["locations"] if row["kind"] == "supplier"}
    if not any(p["sku"] == sku for p in catalog["products"]):
        raise HTTPException(404,"Unknown SKU")
    sets = {sid:group for (key,sid),group in parse_external_sets(raw,catalog).items() if key == sku}
    return names, sets, {}, "external"


def local_series(sku):
    with domain.connect("supply") as db:
        product = db.execute("SELECT name FROM products WHERE sku=%s",(sku,)).fetchone()
        if not product:
            raise HTTPException(404,"Unknown SKU")
        names = {r["id"]:r["name"] for r in db.execute("SELECT id,name FROM locations WHERE kind='supplier' ORDER BY id")}
        sets, revisions = {}, {}
        for r in db.execute("SELECT * FROM supplier_observation_sets WHERE sku=%s",(sku,)):
            sid = r["supplier_id"]
            sets[sid] = Series(sku=sku,supplier_id=sid,currency=r["currency"],rows=r["observations"])
            revisions[sid] = r["revision"]
    if not sets and sku=="SKU-001" and product["name"]=="保温杯 500 ml":
        samples = example_series(sku,names)
        if samples:
            return names, samples, {}, "example"
    return names, sets, revisions, "manual"


@router.get("")
def report(sku: str, supplier_id: str="", compare_id: str=""):
    settings = connections.load()
    config = settings.get("supply",{})
    if config.get("removed"):
        raise HTTPException(409,"供应商数据源已移除 / Supplier source removed")
    if config.get("mode") == "api":
        names, sets, versions, source = external_series(config,sku)
    else:
        names, sets, versions, source = local_series(sku)
    selected = supplier_id or next(iter(names),"")
    if selected and selected not in names:
        raise HTTPException(404,"Unknown supplier")
    compare = compare_id if compare_id in names and compare_id!=selected else next((s for s in names if s!=selected),"")
    records = {sid:recent(s) for sid,s in sets.items()}
    group = sets.get(selected)
    return dict(source=source,source_scope=connections.scope_id("supply",config),sku=sku,supplier_id=selected,compare_id=compare,
                as_of=Day.today(), read_only=connections.is_remote(settings),
                suppliers=[dict(id=sid,name=name,**summary(records.get(sid,[]))) for sid,name in names.items()],
                rows=group.rows if group else [], currency=group.currency if group else "HKD",
                revision=versions.get(selected,0), stats=statistics(records.get(selected,[]),records.get(compare,[])))


@router.put("", dependencies=[Depends(connections.require_local)])
def update(edit: Edit):
    if connections.load().get("supply",{}).get("removed"):
        raise HTTPException(409,"供应商数据源已移除 / Supplier source removed")
    rows = Jsonb([row.model_dump(mode="json",exclude_none=True) for row in edit.rows])
    with domain.connect("supply") as db:
        if not db.execute("SELECT 1 FROM locations,products WHERE id=%s AND kind='supplier' AND sku=%s",
                          (edit.supplier_id, edit.sku)).fetchone():
            raise HTTPException(404,"Unknown SKU or supplier")
        if edit.revision == 0:
            changed = db.execute("""INSERT INTO supplier_observation_sets VALUES (%s,%s,%s,%s,1)
                ON CONFLICT DO NOTHING RETURNING revision""",(edit.sku,edit.supplier_id,edit.currency,rows)).fetchone()
        else:
            changed = db.execute("""UPDATE supplier_observation_sets SET currency=%s,observations=%s,revision=revision+1
                WHERE sku=%s AND supplier_id=%s AND revision=%s RETURNING revision""",
                (edit.currency,rows,edit.sku,edit.supplier_id,edit.revision)).fetchone()
        if not changed:
            raise HTTPException(409,"记录已变更，请重新载入 / Observations changed; reload before editing")
        return changed
