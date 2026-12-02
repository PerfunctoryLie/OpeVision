"""Run regression cases on new disposable databases in the running E-drive test cluster."""
import sys
from pathlib import Path
from uuid import uuid4
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))


def main():
    import psycopg
    from psycopg import sql
    from backend import ai_connections,connections,decision_records,domain,market_connection
    from backend import receiving_review,runtime,supplier_analysis
    from database_cases import CASES
    if not (runtime.DATA/"local-secrets.json").is_file():
        raise SystemExit("Start the E-drive test application first.")
    config=runtime.load_config()
    group="ov_regression_"+uuid4().hex[:12]
    names={kind:group+"_"+kind for kind in ("supply","inventory","sales")}
    created=[]
    with psycopg.connect(runtime.conninfo("admin","postgres",config),autocommit=True) as admin:
        try:
            for name in names.values():
                admin.execute(sql.SQL("CREATE DATABASE {} OWNER supplydesk_app").format(sql.Identifier(name)))
                created.append(name)
            domain.initialize(lambda kind:runtime.conninfo("app",names[kind],config))
            decision_records.initialize()
            supplier_analysis.initialize()
            receiving_review.initialize()
            with (patch.object(connections,"load",return_value={}),
                  patch.object(market_connection,"current",return_value={"mode":"local"}),
                  patch.object(ai_connections,"current",return_value={})):
                for case in CASES:
                    case()
                    print("PASS",case.__name__)
        finally:
            for name in created:
                admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(name)))


if __name__=="__main__":
    main()
