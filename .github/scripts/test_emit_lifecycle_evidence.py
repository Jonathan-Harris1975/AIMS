import runpy
import json, subprocess, sys, tempfile, unittest
from pathlib import Path
SCRIPT=Path(__file__).with_name("emit_lifecycle_evidence.py")
class EvidenceTests(unittest.TestCase):
 def test_unknowns_are_not_green_and_no_secret_values_are_emitted(self):
  with tempfile.TemporaryDirectory() as d:
   out=Path(d)/"evidence.json"
   subprocess.run([sys.executable,str(SCRIPT),"--repository","Example","--head-sha","a"*40,"--trigger-actor","bot","--output",str(out)],check=True,capture_output=True,text=True)
   row=json.loads(out.read_text())
   self.assertEqual(row["final_state"],"UNKNOWN")
   self.assertEqual(row["ci_gate"],"unknown")
   helpers = runpy.run_path(str(SCRIPT))
   self.assertEqual(helpers["result_status"]({"status": "completed", "conclusion": "skipped"}), "unknown")
   self.assertEqual(helpers["result_status"]({"status": "completed", "conclusion": "failure"}), "fail")
   self.assertEqual(helpers["result_status"]({"status": "requested"}), "running")
   self.assertEqual(helpers["combine_statuses"](["pass", "unknown"]), "unknown")
   self.assertEqual(helpers["combine_statuses"](["pass", "fail"]), "fail")
   self.assertEqual(row["repair_attempts"],0)
   self.assertNotIn("token",json.dumps(row).lower())
   schema=json.loads((SCRIPT.parent.parent/"schemas"/"lifecycle-evidence.schema.json").read_text())
   self.assertTrue(set(schema["required"]).issubset(row))
   self.assertTrue(set(row).issubset(schema["properties"]))
   self.assertEqual(row["schema_version"], 2)
   self.assertEqual(row["maintenance_events"], [])
   self.assertFalse(row["maintenance_collection"]["complete"])
 def test_invalid_sha_is_rejected(self):
  with tempfile.TemporaryDirectory() as d:
   result=subprocess.run([sys.executable,str(SCRIPT),"--repository","Example","--head-sha","bad","--output",str(Path(d)/"e.json")],capture_output=True,text=True)
   self.assertNotEqual(result.returncode,0)

# Separate public DAST state from exact-main isolated security coverage.
class PrivateEvidenceTests(unittest.TestCase):
 def setUp(self):
  self.h=runpy.run_path(str(SCRIPT))
  self.sha="a"*40
  self.slug="Jonathan-Harris1975/AIMS"
 def row(self,number=1,**kw):
  return {"id":number,"run_number":number,"run_attempt":1,"head_sha":self.sha,
          "head_branch":"main","head_repository":{"full_name":self.slug},
          "path":".github/workflows/ci.yml","name":"AIMS CI","event":"workflow_dispatch",
          "status":"completed","conclusion":"success",**kw}
 def jobs(self,scan,job="success"):
  return {"jobs":[{"name":"docker","id":1,"head_sha":self.sha,"status":"completed","conclusion":job,
                    "steps":[{"name":"Run isolated AIMS ZAP full scan","status":"completed","conclusion":scan}]}]}
 def test_exact_scan_pass_both_checks_and_scope(self):
  pick=self.h["private_api_evidence_from_runs"]
  passing=pick(self.sha,self.slug,"main",[self.row()],lambda r:self.jobs("success"))
  self.assertEqual(passing,{"boundary":"pass","isolatedFullScan":"pass","evidenceRunId":"1",
                            "scope":"isolated fixture; not live ingress evidence"})
  self.assertEqual(self.h["security_coverage_status"]("not_applicable",passing),"pass")
  self.assertEqual(self.h["security_coverage_status"]("unknown",passing),"unknown")
 def test_skipped_wrong_revision_pr_or_wrong_repo_never_pass(self):
  pick=self.h["private_api_evidence_from_runs"]
  for run in [self.row(head_sha="b"*40),self.row(event="pull_request"),
              self.row(head_repository={"full_name":"another/AIMS"}),self.row(head_branch="other"),
              self.row(name="Other CI")]:
   self.assertEqual(pick(self.sha,self.slug,"main",[run],lambda r:self.jobs("success"))["boundary"],"unknown")
  self.assertEqual(pick(self.sha,self.slug,"main",[self.row()],lambda r:self.jobs("skipped"))["isolatedFullScan"],"unknown")
 def test_newer_failed_scan_overrides_older_pass(self):
  result=self.h["private_api_evidence_from_runs"](self.sha,self.slug,"main",[self.row(1),self.row(2)],
         lambda r:self.jobs("failure","failure") if r["id"]==2 else self.jobs("success"))
  self.assertEqual(result["boundary"],"unknown")
  self.assertEqual(result["isolatedFullScan"],"fail")
  self.assertEqual(self.h["security_coverage_status"]("not_applicable",result),"fail")
 def test_newer_ordinary_skipped_run_does_not_erase_exact_pass(self):
  result=self.h["private_api_evidence_from_runs"](self.sha,self.slug,"main",[self.row(1),self.row(2)],
         lambda r:self.jobs("skipped") if r["id"]==2 else self.jobs("success"))
  self.assertEqual(result["evidenceRunId"],"1")
  self.assertEqual(result["isolatedFullScan"],"pass")
 def test_attempted_cancelled_or_partial_success_does_not_reuse_prior_pass(self):
  pick=self.h["private_api_evidence_from_runs"]
  for scan,job,run_conclusion in [("cancelled","cancelled","cancelled"),("success","failure","failure"),
                                   ("success","success","failure")]:
   runs=[self.row(1),self.row(2,conclusion=run_conclusion)]
   result=pick(self.sha,self.slug,"main",runs,
      lambda r:self.jobs(scan,job) if r["id"]==2 else self.jobs("success"))
   self.assertEqual(result["evidenceRunId"],"2")
   self.assertEqual(self.h["security_coverage_status"]("not_applicable",result),"unknown")
 def test_lifecycle_green_only_when_coverage_passes(self):
  row={key:"pass" for key in self.h["STATUS_FIELDS"]}
  for coverage,state in [("unknown","UNKNOWN"),("fail","SERVICE_BLOCKED"),("pass","GREEN")]:
   row.update(security_coverage_status=coverage,final_state="UNKNOWN")
   self.assertEqual(self.h["lifecycle_final_state"](row,security_status="pass"),state)
   self.assertEqual(self.h["lifecycle_complete"](row),coverage=="pass")

 def test_real_collector_selector_reads_only_selected_evidence_source(self):
  import io, os, urllib.parse, urllib.request
  from unittest.mock import patch
  class FixtureOpener:
   def __init__(fixture, owner, drift=False):
    fixture.owner=owner;fixture.paths=[];fixture.head_reads=0;fixture.drift=drift
   def open(fixture,request,timeout):
    parsed=urllib.parse.urlsplit(request.full_url);path=parsed.path.removeprefix("/repos/"+self.slug)
    fixture.paths.append(path)
    if not path: data={"full_name":self.slug,"default_branch":"main"}
    elif path=="/commits/main":
     fixture.head_reads+=1
     data={"sha":"b"*40 if fixture.drift and fixture.head_reads>1 else self.sha}
    elif path.endswith("/check-runs") or path.endswith("/status"):
     data={"check_runs":[],"sha":self.sha,"statuses":[]}
    elif path.endswith("/koyeb-deployment-watch.yml/runs"): data={"workflow_runs":[]}
    elif path.endswith("/dast.yml/runs"): data={"workflow_runs":[]}
    elif path.endswith("/ci.yml/runs"): data={"workflow_runs":[self.row()]}
    elif path=="/actions/runs/1/jobs": data=self.jobs("success")
    else: raise AssertionError(path)
    return io.BytesIO(json.dumps(data).encode())
  for flag,expect_private,drift in [("false",False,False),("true",True,False),("invalid",False,False),("true",True,True)]:
   fixture=FixtureOpener(self,drift)
   record={key:"unknown" for key in self.h["STATUS_FIELDS"]}
   record.update(repository="AIMS",head_sha=self.sha,dast_status="unknown",final_state="UNKNOWN",
       not_applicable_reasons={},private_api_security=self.h["empty_private_api_security"]())
   with patch.dict(os.environ,{"GH_TOKEN":"fixture","GITHUB_REPOSITORY":self.slug,"AIMS_PRIVATE_DAST_ENABLED":flag}), \
        patch.object(urllib.request,"build_opener",return_value=fixture):
    self.h["collect_current_evidence"](record)
   self.assertEqual(any(path.endswith("/ci.yml/runs") for path in fixture.paths),expect_private)
   self.assertEqual(any(path.endswith("/dast.yml/runs") for path in fixture.paths),flag=="false")
   self.assertEqual(record["security_coverage_status"],"pass" if expect_private and not drift else "unknown")
   self.assertEqual(record["dast_status"],"not_applicable" if expect_private and not drift else "unknown")
   self.assertNotEqual(record["final_state"],"GREEN")


class LauncherTests(unittest.TestCase):
 def test_manual_and_monthly_schedule_exclusive(self):
  import os
  import textwrap
  source=(SCRIPT.parent.parent/"workflows"/"weekend-phase-launcher.yml").read_text()
  resolver=textwrap.dedent(source.split("          set -euo pipefail",1)[1].split("      - name: Dispatch phase workflow",1)[0])
  resolver="set -euo pipefail\n"+resolver
  dispatcher=textwrap.dedent(source.split("      - name: Dispatch phase workflow",1)[1].split("        run: |\n",1)[1].split("      - name:",1)[0])
  with tempfile.TemporaryDirectory() as d:
   root=Path(d); output=root/"outputs"; log=root/"calls"
   date=root/"date"; date.write_text('#!/bin/sh\nprintf "%s" "$FIXTURE_OFFSET"\n');date.chmod(0o755)
   gh=root/"gh";gh.write_text('#!/bin/sh\nprintf "%s\\n" "$*" >> "$FIXTURE_LOG"\n');gh.chmod(0o755)
   for event,phase,cron,offset,flag,expected in [
      ("schedule","","17 22 1 * *","+0000","false","dast.yml"),
      ("schedule","","17 22 1 * *","+0000","true","ci.yml"),
      ("schedule","","17 21 1 * *","+0100","true","ci.yml"),
      ("schedule","","17 21 1 * *","+0000","true",None),
      ("schedule","","17 22 1 * *","+0100","true",None),
      ("schedule","","0 10 * * 6","+0000","true","ci.yml"),
      ("schedule","","0 9 * * 6","+0100","true","ci.yml"),
      ("schedule","","0 10 * * 6","+0000","invalid","ci.yml"),
      ("workflow_dispatch","dast","","+0000","false","ci.yml"),
      ("workflow_dispatch","dast","","+0000","true","ci.yml"),
      ("workflow_dispatch","ci","","+0000","true","ci.yml"),
      ("workflow_dispatch","council","","+0000","true","council.yml")]:
    output.write_text("");log.write_text("")
    env={**os.environ,"PATH":str(root)+":"+os.environ["PATH"],"GITHUB_OUTPUT":str(output),
         "EVENT_NAME":event,"MANUAL_PHASE":phase,"SCHEDULE_EXPR":cron,"FIXTURE_OFFSET":offset,
         "PRIVATE_DAST_ENABLED":flag,"FIXTURE_LOG":str(log),"GITHUB_REPOSITORY":"fixture/AIMS","DEFAULT_BRANCH":"main"}
    subprocess.run(["bash","-c",resolver],env=env,check=True,capture_output=True)
    values=dict(line.split("=",1) for line in output.read_text().splitlines())
    if expected is None:
     self.assertEqual(values["run"],"false");self.assertEqual(log.read_text(),"");continue
    self.assertEqual(values["workflow"],expected)
    private=expected=="ci.yml" and (phase=="dast" or cron.startswith("17 "))
    self.assertEqual(values["private_scan"],"true" if private else "false")
    subprocess.run(["bash","-c",dispatcher],env={**env,"WORKFLOW":expected,"PRIVATE_SCAN":values["private_scan"]},check=True)
    self.assertEqual(len(log.read_text().splitlines()),1)
    self.assertEqual("-f private_security_scan=true" in log.read_text(),private)
   invalid={**env,"PRIVATE_DAST_ENABLED":"invalid","EVENT_NAME":"schedule","SCHEDULE_EXPR":"17 22 1 * *","FIXTURE_OFFSET":"+0000"}
   self.assertNotEqual(subprocess.run(["bash","-c",resolver],env=invalid,capture_output=True).returncode,0)

class ScannerGateTests(unittest.TestCase):
 def test_shell_gate_rejects_scan_failure_and_preserves_full_scope(self):
  import os
  script=SCRIPT.parent.parent.parent/"scripts"/"verify_isolated_aims_zap.sh"
  with tempfile.TemporaryDirectory() as d:
   root=Path(d); log=root/"calls"; fake=root/"docker"
   fake.write_text("""#!/bin/sh
printf '%s\n' "$*" >> "$FIXTURE_LOG"
case "$1" in
 inspect)
  case "$3" in
   *NetworkMode*) echo none ;;
   *PortBindings*) echo '{}' ;;
   *State.Running*) echo true ;;
  esac ;;
 logs) echo 'AIMS isolated private HTTP boundary passed' ;;
 run) case "$*" in *zap-full-scan.py*) exit "$FIXTURE_SCAN_EXIT" ;; esac ;;
esac
exit 0
""")
   fake.chmod(0o755)
   for status in (0,1,124):
    log.write_text("")
    env={**os.environ,"PATH":str(root)+":"+os.environ["PATH"],"FIXTURE_LOG":str(log),"FIXTURE_SCAN_EXIT":str(status)}
    result=subprocess.run(["bash",str(script)],env=env,capture_output=True,text=True)
    self.assertEqual(result.returncode,status)
    calls=log.read_text()
    self.assertIn("--network none aims:ci",calls)
    self.assertIn("--network container:aims-ci-zap-api ghcr.io/zaproxy/zaproxy@sha256:",calls)
    self.assertIn("zap-full-scan.py -t http://127.0.0.1:3000 -I -m 60",calls)
    self.assertNotIn("maxScanDurationInMins",calls)
    self.assertEqual("Isolated AIMS ZAP full scan completed" in result.stdout,status==0)

if __name__=="__main__": unittest.main()
