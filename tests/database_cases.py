"""Regression cases for an isolated, seeded OpeVision test cluster (see run_database.py)."""
import base64
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from decimal import Decimal
from io import BytesIO
from unittest.mock import patch
from uuid import uuid4

from fastapi import HTTPException
from openpyxl import Workbook, load_workbook
from backend import connections, data_export, decision_records, domain, price_analysis
from backend import quote_check, quote_import, quote_versions, receiving_review, service


def rejects(status, function, *args):
    try:
        function(*args)
    except HTTPException as exc:
        assert exc.status_code == status, (status,exc.detail)
    else:
        raise AssertionError(f"Expected HTTP {status} from {function.__name__}")


def test_pack_catalogue_and_repair():
    v=quote_versions
    pair=("SKU-001","SUP-01")
    request=v.Review(sku=pair[0],supplier_id=pair[1],unit_price="100",moq=12,pack_size=12,
                     price_basis="pack",freight="included",quantity=24,source_text="One dozen",
                     tiers=[{"min_qty":36,"unit_price":"95"}])
    token=v.preview(request)["token"]
    confirm=v.Confirm(**request.model_dump(),token=token)
    saved=v.confirm(confirm)["proposed"]
    assert v.confirm(confirm)["proposed"]["id"]==saved["id"]
    def amount(qty):
        return quote_check.lookup(quote_check.Query(sku=pair[0],supplier_id=pair[1],quantity=qty,as_of=v.today()))
    assert amount(24)["goods_amount"]=="200.00"
    assert amount(36)["goods_amount"]=="285.00"
    assert amount(25)["status"]=="not_whole_pack"
    with domain.connect("supply") as db:
        live=v.catalogue(db,*pair)
        assert live["unit_price"]=="8.333333333333333333"
        assert live["tiers"][0]["unit_price"]=="7.916666666666666667"
        # Simulate an old 0.3.1 catalogue after publication removed a valid row.
        db.execute("DELETE FROM quotes WHERE sku=%s AND supplier_id=%s",pair)
        db.execute("ALTER TABLE quotes ALTER COLUMN unit_price TYPE numeric(12,2)")
        db.execute("ALTER TABLE quote_tiers ALTER COLUMN unit_price TYPE numeric(12,2)")
        db.execute(v.SCHEMA)
        v.initialize(db)
        v.initialize(db)
        assert v.catalogue(db,*pair)==live
        assert v.history(db,*pair)[0]["id"]==saved["id"]
    peer=connections.read_state(peer_snapshot=True)
    assert "quote_version_terms" not in peer
    opt_in={**peer,"quote_version_terms":connections.read_state()["quote_version_terms"]}
    assert price_analysis.optional_inputs(opt_in)["quote_version_terms"][0]["pack_size"]==12
    with domain.connect("supply") as db:
        change=service.QuoteEdit(sku=pair[0],supplier_id=pair[1],previous_price=float(live["unit_price"]),unit_price="9.00")
        v.edit_catalogue(db,change)
    assert amount(24)["goods_amount"]=="216.00"
    assert amount(36)["goods_amount"]=="285.00"
    tiny=v.Terms(unit_price=".01",pack_size=10**9,price_basis="pack").canonical()
    assert Decimal(v.catalogue_values(tiny)["unit_price"])==Decimal("0.00000000001")
    results=quote_check.run_evaluation(quote_check.Eval())["results"]
    assert len(results)==5 and all(r["passed"] for r in results)


def test_excel_evidence_exports_and_import_currency():
    v=quote_versions
    evidence_text="现场📦报价"*700
    r=v.Review(sku="SKU-001",supplier_id="SUP-02",unit_price=10,pack_size=1,moq=1,
               freight="included",source_text=evidence_text)
    token=v.preview(r)["token"]
    saved=v.confirm(v.Confirm(**r.model_dump(),token=token))["proposed"]
    assert all(e["text"]==evidence_text for e in saved["evidence"].values())
    with domain.connect("supply") as db:
        raw=db.execute("SELECT evidence FROM quote_versions WHERE id=%s",(saved["id"],)).fetchone()["evidence"]
    assert sum(e.get("text")==evidence_text for e in raw.values())==1
    assert load_workbook(BytesIO(data_export.download("xlsx","en",["supply"]).body)).sheetnames
    assert data_export.download("csv","zh",["supply"]).body.startswith(b"PK")
    old={"evidence":saved["evidence"]}
    out=BytesIO()
    data_export.excel_workbook(out,{"old":[old]},"en",[data_export.Table("old","旧证据","Old evidence","evidence")])
    wb=load_workbook(out)
    parts=list(wb["Long text"].values)[1:]
    assert json.loads("".join(p[4] for p in parts))==old["evidence"]
    assert [p[3] for p in parts]==list(range(1,len(parts)+1))
    def upload(fmt,heading="Unit price"):
        wb=Workbook();sh=wb.active;sh.append(["SKU",heading]);sh.append(["X",25]);sh["B2"].number_format=fmt
        out=BytesIO();wb.save(out)
        req=quote_import.Upload(supplier_id="S",file_name="quotes.xlsx",file_b64=base64.b64encode(out.getvalue()).decode())
        return quote_import.parse_sheet(req,details=True)
    for fmt in ['"USD" 0.00','[$€-407]#,##0.00','"CNY" 0.00']:
        rejects(422,upload,fmt)
    rejects(422,upload,'$0.00')
    assert upload('$0.00','Unit price (HKD)')[0][2]==25
    assert upload('"HKD" 0.00')[0][2]==25
    assert quote_import.excel_term("tiers","100:5.00;")==[{"min_qty":100,"unit_price":"5.00"}]


def test_write_retries_and_inspection_history():
    r=receiving_review
    po=uuid4()
    decision_records.add_purchase(decision_records.Purchase(request_id=po,po_number="TEST-"+str(po)[:8],
        line_number=1,sku="SKU-001",supplier_id="SUP-01",warehouse_id="WH-01",expected_date=date.today(),qty=10))
    fields=r.Requirements(kind="ball valve",size="DN50",pressure="PN16",material="304",connection="flanged",quantity=10)
    rfq=r.RFQ(id=uuid4(),sku="SKU-001",version=0,description="valve",fields=fields)
    with ThreadPoolExecutor(2) as pool:
        first,second=pool.map(r.save_rfq,[rfq,rfq])
    assert first==second and first["version"]==1
    rejects(409,r.save_rfq,rfq.model_copy(update={"description":"different"}))
    r.bind_spec(r.Bind(purchase_id=po,rfq_id=rfq.id,rfq_version=1,previous=0))
    receive=decision_records.ReceivePurchase(request_id=uuid4(),purchase_id=po,qty=10)
    receipt=decision_records.receive_purchase(receive)["id"]
    assert decision_records.receive_purchase(receive)["id"]==receipt
    inspection=r.Inspection(id=uuid4(),receipt_id=receipt,result="pass",checked=list(r.FIELDS),
                            spec_versions={str(po):1},observation="All six fields matched",inspector="A")
    with ThreadPoolExecutor(2) as pool:
        first,second=pool.map(r.inspect,[inspection,inspection])
    assert first==second
    rejects(409,r.inspect,inspection.model_copy(update={"inspector":"B"}))
    update=rfq.model_copy(update={"version":1,"fields":fields.model_copy(update={"material":"316"})})
    assert r.save_rfq(update)==r.save_rfq(update)
    r.bind_spec(r.Bind(purchase_id=po,rfq_id=rfq.id,rfq_version=2,previous=1))
    assert r.inspect(inspection)==first
    rejects(409,r.inspect,inspection.model_copy(update={"id":uuid4()}))
    result=r.lot(receipt);hist=result["cases"]
    assert len(hist)==1 and hist[0]["spec_changed"]
    assert result["purchases"][0]["fields"]["material"]=="316"
    assert hist[0]["spec_history"][0]["fields"]["material"]=="304"
    assert hist[0]["spec_history"][0]["version"]==1


def test_ai_snapshot_and_named_supplier():
    state=connections.read_state()
    rev=state["assistant_revision"]
    assert connections.read_state()["assistant_revision"]==rev
    q=service.Question(sku="SKU-001",question="比较报价",analysis="旧页面计算",analysis_kind="price",expected_revision=rev)
    with patch.object(service.ai_connections,"provider",return_value="remote"),patch.object(service.ai_connections,"chat",return_value="mocked") as transport:
        assert service.answer(q)["text"]=="mocked" and transport.call_count==1
        with domain.connect("supply") as db:
            db.execute("UPDATE quotes SET unit_price=40 WHERE supplier_id='SUP-02' AND sku='SKU-001'")
        rejects(409,service.answer,q)
        rejects(409,service.answer,q.model_copy(update={"expected_revision":None}))
        assert transport.call_count==1
    report={"source":"manual","source_scope":state["source_scopes"]["supply"]["id"],"as_of":date.today(),
            "suppliers":[{"id":f"S{i}","name":f"Vendor {i}","pass_rate":1-i/100} for i in range(1,22)]}
    with patch.object(service.supplier_analysis,"report",return_value=report):
        metric=[service.PERFORMANCE_METRICS[1]]
        for name in ["S21","Vendor 21"]:
            question=q.model_copy(update={"question":f"请问{name}的合格率","analysis":""})
            s=service.performance_summary(question,state,metric)
            assert "(S21)" in s and "79.00%" in s and "(S2)" not in s
        s=service.performance_summary(q.model_copy(update={"question":"合格率"}),state,metric)
        assert "20 / 21" in s


CASES=(test_pack_catalogue_and_repair,test_excel_evidence_exports_and_import_currency,
       test_write_retries_and_inspection_history,test_ai_snapshot_and_named_supplier)
