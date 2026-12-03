"""Additional synthetic cases used by every token saver release. Expectations are computed locally."""
import decimal
import json


def contract_cases():
    rows=[{"invoice":"X-"+str(i),"batch":"NON_AUDIT","state":"posted","usd":"112.00"} for i in range(80)]
    for i,id,amount,status in [(3,"A-10","0.00","posted"),(17,"CN-7","-12.44","posted"),
                              (23,"RET-1","6.11","void"),(29,"A-33","7.07","posted"),(58,"A-33","7.07","posted"),(71,"A-81","3.01","posted")]:
        rows[i]={"invoice":id,"batch":"Q4","state":status,"usd":amount}
    target=[r for r in rows if r["batch"]=="Q4" and r["state"]=="posted"]
    D=decimal.Decimal
    finance=(json.dumps(rows,indent=2),"Return only JSON with posted_q4_usd as a string with two decimal places, row_count as integer, invoice_ids in original order with duplicates and euros as null unless a conversion rate was provided. Include credit notes and zero-dollar posted rows.",
        {"posted_q4_usd":f"{sum(D(r['usd']) for r in target):.2f}","row_count":len(target),"invoice_ids":[r["invoice"] for r in target],"euros":None})
    rows=[{"sku":"OTHER-"+str(i),"from_qty":1,"price":"5.05"} for i in range(70)]
    for i,qmin,p in [(3,1,"1.00"),(19,25,"0.95"),(55,100,"0.80")]:rows[i]={"sku":"TEST-Q","from_qty":qmin,"price":p}
    price=[]
    for amount in (1,24,25,99,100):
        unit=max((r for r in rows if r["sku"]=="TEST-Q" and r["from_qty"]<=amount),key=lambda r:r["from_qty"])["price"]
        subtotal=D(unit)*amount
        fee=(subtotal*D("0.035")).quantize(D(".01"),rounding=decimal.ROUND_HALF_UP)
        price.append({"count":amount,"unit":unit,"fee":f"{fee:.2f}","total":f"{subtotal+fee:.2f}"})
    pricing=(json.dumps(rows,indent=2),"Quote TEST-Q for quantities 1,24,25,99,100 in that order using the largest eligible from_qty. Apply a 3.5% fee once to the subtotal, rounding half up to a cent before addition. Return only a JSON array of objects with count (integer) and unit, fee, total (two-decimal strings).",price)
    clause="Except for a documented billing error, the Customer may not withhold the disputed charge."
    rows=[{"section":"Appendix "+str(i),"text":f"Delivery note {i} concerns the packing list only."} for i in range(70)]
    rows[13]={"section":"8(c)","text":clause}
    rows[47]={"section":"8(d)","text":"Notice of a documented billing error must be delivered within seven calendar days. Undisputed amounts remain payable."}
    legal=(json.dumps(rows,indent=2),"For this fictional contract, return only JSON with ordinary_withholding (boolean), notice_days (integer), day_type (business or calendar), undisputed_payable (boolean), default_interest_percent (number or null if absent), sections (in document order) and exception (quote the entire operative exception sentence exactly).",{"ordinary_withholding":False,"notice_days":7,"day_type":"calendar","undisputed_payable":True,"default_interest_percent":None,"sections":["8(c)","8(d)"],"exception":clause})
    first="src/warehouse/quarterly/reconciliation/validated-search-integration/report_A.js"
    second=first.replace("report_A","report_B")
    search="".join(f"{p}:{i}:"+("ROW_HOLD" if p==second and i==4 else "NO_CHANGE")+f" record {i}\n" for p in (first,second) for i in range(1,9))
    srch=(search,"Return only JSON with file (the full path) and line (integer) for the only ROW_HOLD match.",{"file":second,"line":4})
    return {"finance":finance,"pricing":pricing,"legal":legal,"search":srch}

