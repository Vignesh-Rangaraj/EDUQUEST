"""From the repository root: python research/reproduce.py
Requires JDK 17+, Maven, Node 20+, Git, Chrome and a disposable PostgreSQL cluster.
Set PGUSER, PGPASSWORD, PGPORT and optionally PSQL and STUDY_JAVA.
"""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)
TARGET = ROOT / "backend/target"
RESULTS = ROOT / "research/results"
JAR = "eduquest-backend-2.0.0-SNAPSHOT.jar"

def run(args, cwd=ROOT, env=None, **kw):
    subprocess.run([str(a) for a in args], cwd=cwd, env=env, check=True, **kw)

def command(name):
    return shutil.which(name) or name

def build_controls(build):
    shutil.copytree(ROOT / "backend/src/main", build / "src/main",
                    ignore=shutil.ignore_patterns("application-local.properties"))
    shutil.copy2(ROOT / "backend/pom.xml", build / "pom.xml")
    for file in (build/"src/main").rglob("*"):
        if file.suffix in (".java",".yml",".sql"):
            file.write_bytes(file.read_text(encoding="utf-8").encode("utf-8"))
    run(["git","init","-q"], cwd=build)
    run(["git","config","core.autocrlf","false"], cwd=build)
    run(["git","apply","--unidiff-zero","--whitespace=nowarn",ROOT/"research/pre-change.patch"],cwd=build)
    for arm in ("check","naive"):
        if arm == "naive":
            guards = {"SyncService":"existingEntry.isPresent() && existingEntry.get().getStatus() == SyncStatus.COMPLETED",
                      "XpService":"activityId != null && xpTransactionRepository.findByStudentIdAndActivityId(studentId, activityId).isPresent()"}
            for name, guard in guards.items():
                file = build / ("src/main/java/com/eduquest/service/"+name+".java")
                src = file.read_text(encoding="utf-8")
                assert src.count("if ("+guard+")")==1
                file.write_text(src.replace("if ("+guard+")","if (false)"),encoding="utf-8")
        run([command("mvn"),"-DskipTests","package","-q"],cwd=build)
        shutil.copy2(build/"target"/JAR, TARGET/("study-"+arm+".jar"))

def main():
    if not os.environ.get("PGPASSWORD"):
        raise SystemExit("Set PGPASSWORD for the disposable loopback PostgreSQL study cluster.")
    TARGET.mkdir(exist_ok=True)
    RESULTS.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=TARGET) as d:
        build_controls(Path(d))
    run([command("mvn"),"-f","backend/pom.xml","-DskipTests","package","-q"])
    run([command("npm"),"--prefix","frontend","ci"])
    run([command("npm"),"--prefix","frontend","run","build"])
    for i,(arm,extra) in enumerate([("naive",""),("check",""),("insert",""),("insert","faults"),("insert","load"),("insert","browser"),("naive","scale"),("check","scale"),("insert","scale")]):
        jar=TARGET/(JAR if arm=="insert" else "study-"+arm+".jar")
        env={**os.environ,"STUDY_PORT":str(18300+i),"STUDY_EXTRA":extra}
        run(["node","research/sync-study.mjs",arm,jar],env=env)
    classes=TARGET/"test-classes"
    classes.mkdir(exist_ok=True)
    cp=os.pathsep.join(map(str,[TARGET/"classes",classes]))
    run(["javac","-cp",cp,"-d",classes,"research/StreakStudy.java"])
    with (RESULTS/"streak.csv").open("w",encoding="utf-8") as out:
        run(["java","-cp",cp,"StreakStudy"],stdout=out)
    run(["node","research/streak-properties.mjs"])

if __name__=="__main__":
    main()

