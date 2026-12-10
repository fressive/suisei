# Unsupervised Learning Field Playbook

## Environment Preconditions

| Item | Requirement | Check |
|---|---|---|
| Runtime | Python 3.9+ | `python3 --version` |
| Libraries | `numpy>=1.24`, `pandas>=2.0`, `scikit-learn>=1.2`, `scipy>=1.10` | `python3 -c "import sklearn;print(sklearn.__version__)"` |
| Dataset | Label-free feature table, numeric columns only, ≥100 rows, ≥10 columns | `python3 -c "import pandas as pd;print(pd.read_csv('feats.csv').shape)"` |
| Working dir | Writable scratch space for artifacts (CSV/PNG) | `mkdir -p ~/pentest/unsup && cd ~/pentest/unsup` |
| Data provenance | Telemetry collected with operator consent / on owned assets only | manual |

Install:

```bash
python3 -m venv ~/pentest/unsup/.venv
source ~/pentest/unsup/.venv/bin/activate
pip install "numpy>=1.24" "pandas>=2.0" "scikit-learn>=1.2" "scipy>=1.10" matplotlib
```

---

## K-Means Clustering of Host / Network Telemetry

**When to use:** You hold unlabeled event or connection logs and need to partition them into behavioral cohorts to spot outliers, command-and-control clusters, or beaconing without any ground truth.

Actions:

1. Load the feature table and confirm every column is numeric.
2. Drop identifier columns (IPs, hostnames, timestamps-as-strings) — they distort distance.
3. Scale all features (see *Feature Scaling* below) before clustering.
4. Fit K-Means with `n_init=20` and a fixed `random_state` for reproducibility.
5. Write cluster assignments back to the source rows so each raw event remains traceable to its label.
6. Rank clusters by size and by centroid profile to name them ("beacon-like", "bulk transfer").

```bash
cd ~/pentest/unsup
cat > kmeans_triage.py <<'PY'
import argparse, pandas as pd
from sklearn.cluster import KMeans
from sklearn.preprocessing import StandardScaler
from sklearn.metrics import silhouette_score

ap = argparse.ArgumentParser()
ap.add_argument("csv")
ap.add_argument("-k", type=int, default=8)
ap.add_argument("-o", default="clustered.csv")
a = ap.parse_args()

df = pd.read_csv(a.csv)
feats = df.select_dtypes("number").drop(columns=["src_ip", "dst_ip"], errors="ignore")
X = StandardScaler().fit_transform(feats.fillna(0))

km = KMeans(n_clusters=a.k, n_init=20, random_state=42)
labels = km.fit_predict(X)

df["cluster"] = labels
df.to_csv(a.o, index=False)

print("silhouette:", round(silhouette_score(X, labels), 4))
for c in sorted(set(labels)):
    print(f"\n== cluster {c}  n={int((labels==c).sum())}")
    print(pd.Series(km.cluster_centers_[c], index=feats.columns).sort_values(key=abs, ascending=False).head(6))
PY
python3 kmeans_triage.py events.csv -k 8 -o clustered.csv
```

Interpret the centroid printout: the top-loading features define the cohort's behavior signature. A cluster whose centroid spikes on `bytes_out` and `interval_std` while `unique_dst` stays low is typical beaconing; a cluster with high `bytes_in` and high `unique_dst` is typical bulk transfer or scanning.

---

## Choosing K (Elbow Method and Silhouette Score)

**When to use:** The cluster count is unknown and you must justify it before reporting findings.

Actions:

1. Sweep K from 2 to `min(30, n_rows // 5)`.
2. Record inertia (sum of squared distances) and mean silhouette score per K.
3. Plot inertia vs K and locate the elbow — the point where the curve's slope flattens.
4. Select the K with the highest silhouette score, but only if it does not contradict the elbow.
5. If both signals disagree, take the elbow K and validate it by manually inspecting 5 sampled rows per cluster.

```bash
cat > pick_k.py <<'PY'
import pandas as pd
from sklearn.cluster import KMeans
from sklearn.preprocessing import StandardScaler
from sklearn.metrics import silhouette_score

df = pd.read_csv("events.csv")
feats = df.select_dtypes("number").drop(columns=["src_ip","dst_ip"], errors="ignore")
X = StandardScaler().fit_transform(feats.fillna(0))

rows = []
for k in range(2, min(30, len(df)//5) + 1):
    lab = KMeans(n_clusters=k, n_init=20, random_state=42).fit_predict(X)
    rows.append({"k": k,
                 "inertia": KMeans(n_clusters=k, n_init=20, random_state=42).fit(X).inertia_,
                 "silhouette": silhouette_score(X, lab) if len(set(lab)) > 1 else -1})
r = pd.DataFrame(rows)
r.to_csv("k_sweep.csv", index=False)
print(r.to_string(index=False))
PY
python3 pick_k.py
```

Decision table:

| Signal | Meaning | Action |
|---|---|---|
| Sharp inertia drop at K | Natural partition boundary exists | Use that K |
| Silhouette highest at K=2 | Only a coarse in/out split is supported | Report as binary triage, not families |
| Silhouette < 0.25 | Cluster structure weak | Do not report clusters; pivot to anomaly detection |
| Elbow at 3, silhouette peaks at 9 | Over-segmentation risk | Validate by row sampling before use |

---

## Feature Scaling (Mandatory for K-Means)

**When to use:** Any time raw features have different units — a feature in bytes will otherwise dominate one in seconds.

Precondition: `scikit-learn` installed. Failures seen when scaling is skipped: the byte-valued column absorbs 95%+ of the variance and every cluster splits on transfer size alone.

Actions:

1. Prefer `StandardScaler` (zero mean, unit variance) for roughly symmetric features.
2. Use `RobustScaler` when features have heavy tails or spikes (common in `bytes_out`, `process_runtime`).
3. Use `MinMaxScaler` only when you need to keep the output in [0,1] for distance-based comparison.
4. Use `PowerTransformer` for strongly skewed count features (`packets`, `syscalls`) before log-transforming manually.
5. Fit the scaler on the training slice only, then apply the same fitted object to live data.

```bash
cat > scale_check.py <<'PY'
import pandas as pd
from sklearn.preprocessing import StandardScaler, RobustScaler, PowerTransformer
from sklearn.impute import SimpleImputer

df = pd.read_csv("events.csv")
feats = df.select_dtypes("number").drop(columns=["src_ip","dst_ip"], errors="ignore")
Xi = SimpleImputer(strategy="median").fit_transform(feats)
out = pd.DataFrame(StandardScaler().fit_transform(Xi), columns=feats.columns)
print(out.skew().sort_values(key=abs, ascending=False).head(10))
print("\nfeature means (should be ~0):")
print(out.mean().round(4).to_string())
PY
python3 scale_check.py
```

Manual log transform for count features, before scaling:

```python
import numpy as np
df["log_bytes_out"] = np.log1p(df["bytes_out"])
df["log_unique_dst"] = np.log1p(df["unique_dst"])
```

---

## Anomaly Flagging from Cluster Residuals

**When to use:** Clustering produced no meaningful structure, or you need a ranked list of the most unusual events regardless of cluster shape.

Precondition: scaled feature matrix `X` and a fitted `KMeans` model with `n_clusters >= 2`.

Actions:

1. Compute each row's distance to its own centroid.
2. Rank rows descending by distance — the tail is the anomaly candidate list.
3. Cross-reference the tail against ground truth you do hold (known bad IPs, sanctioned admin windows, scanner sources) to estimate precision.
4. Suppress rows explained by known automation (your own scanners, backup jobs) before escalation.
5. Report residual values, not just labels, so the operator can judge severity.

```bash
cat > anomalies.py <<'PY'
import pandas as pd
from sklearn.cluster import KMeans
from sklearn.preprocessing import StandardScaler

df = pd.read_csv("events.csv")
feats = df.select_dtypes("number").drop(columns=["src_ip","dst_ip"], errors="ignore")
X = StandardScaler().fit_transform(feats.fillna(0))
km = KMeans(n_clusters=8, n_init=20, random_state=42).fit(X)
df["cluster"] = km.labels_
df["residual"] = ((X - km.cluster_centers_[km.labels_])**2).sum(axis=1)**0.5
df.sort_values("residual", ascending=False).head(50).to_csv("anomaly_top.csv", index=False)
print(df["residual"].describe().round(3))
PY
python3 anomalies.py
```

Rule of thumb: flag rows whose residual exceeds `mean + 3*std` of the residual distribution.

```bash
python3 -c "
import pandas as pd
d = pd.read_csv('anomaly_top.csv')
th = d['residual'].mean() + 3*d['residual'].std()
print('threshold', round(th,3)); print(d[d['residual']>th][['src_ip','dst_port','bytes_out','cluster','residual']].to_string(index=False))"
```

---

## Malware Family / Behavior Clustering

**When to use:** You have a batch of suspect binaries or scripts and want to group them by static or dynamic features to reduce manual triage volume.

Precondition: one feature row per sample, features extracted offline (strings, imported API counts, opcode histograms, behavioral trace summaries). Binaries must be yours or explicitly authorized samples — do not fetch third-party malware from public repos.

Actions:

1. Build a per-sample numeric feature vector (API call counts, section entropy, imported function counts, network-host count).
2. Normalize each vector (L2) so sample size and file length do not dominate.
3. Cluster with K-Means; use K from the elbow/silhouette sweep above.
4. Label each cluster by its most distinctive features and by the sample(s) the analyst already confirmed.
5. Carry labels forward into the case file; re-cluster when new samples arrive.

```bash
cat > family_cluster.py <<'PY'
import pandas as pd, numpy as np
from sklearn.cluster import KMeans
from sklearn.preprocessing import normalize
from sklearn.metrics import silhouette_score

df = pd.read_csv("samples_features.csv")   # one row per sample, numeric columns
cols = df.select_dtypes("number").columns.tolist()
X = normalize(df[cols].fillna(0).values)
k = int(open("k_sweep.csv").read().strip().split("\n")[-1].split(",")[0].strip("k")) if False else 4
lab = KMeans(n_clusters=k, n_init=20, random_state=42).fit_predict(X)
df["family"] = lab
df.to_csv("samples_families.csv", index=False)
print("silhouette", round(silhouette_score(X, lab), 3))
for c in sorted(set(lab)):
    g = df[df.family==c]
    print(c, len(g), g[cols].mean().sort_values(ascending=False).head(4).round(3).to_dict())
PY
python3 family_cluster.py
```

---

## Agglomerative and DBSCAN for Non-Globular Clusters

**When to use:** K-Means assumptions break down — clusters are elongated, ring-shaped, or have wildly different densities (common with beacon intervals and port distributions).

Precondition: `scikit-learn` ≥ 1.2, scaled feature matrix. DBSCAN requires a distance metric that suits the data; use HDBSCAN-like behavior via `eps`/`min_samples` tuning or `scikit-learn-extra` if installed.

Actions:

1. Try DBSCAN with `metric="euclidean"`, sweep `min_samples` in {5, 10, 20, 50} and `eps` over a small grid.
2. Keep the setting that yields stable cluster counts across seeds; DBSCAN is deterministic given fixed data.
3. Treat points labeled `-1` as noise — for pentest triage, noise is often the interesting subset.
4. Compare with Ward-linkage agglomerative clustering on the same data as a sanity check.

```bash
cat > dbscan_scan.py <<'PY'
import pandas as pd
from sklearn.cluster import DBSCAN
from sklearn.preprocessing import StandardScaler

df = pd.read_csv("events.csv")
feats = df.select_dtypes("number").drop(columns=["src_ip","dst_ip"], errors="ignore")
X = StandardScaler().fit_transform(feats.fillna(0))
for ms in (5, 10, 20, 50):
    for eps in (0.3, 0.5, 0.8, 1.2):
        lab = DBSCAN(eps=eps, min_samples=ms).fit_predict(X)
        n = len(set(lab)) - (1 if -1 in lab else 0)
        print(f"min_samples={ms:>3} eps={eps:<4} clusters={n:<3} noise={(lab==-1).sum()}")
PY
python3 dbscan_scan.py
```

Pick the row where noise fraction is between 5% and 30%; clusters collapsing to 1 or noise above 50% means the feature set is not discriminative — change features, not parameters.

---

## Isolation Forest for Unsupervised Anomaly Scoring

**When to use:** You want an anomaly ranking that does not depend on cluster geometry at all, or clustering failed to produce usable structure.

Precondition: numeric feature matrix; no labels required; `scikit-learn` ≥ 1.0.

Actions:

1. Fit `IsolationForest` with `contamination="auto"` when the expected anomaly rate is unknown.
2. Set `contamination` explicitly (e.g. `0.02`) when you know the operator's tolerable false-positive volume.
3. Rank by `score_samples` (higher = more anomalous) and write the top-N candidates.
4. Feed the resulting candidate list back into manual triage; treat it as a prioritization aid, not a verdict.

```bash
cat > iforest.py <<'PY'
import pandas as pd
from sklearn.ensemble import IsolationForest
from sklearn.preprocessing import RobustScaler

df = pd.read_csv("events.csv")
feats = df.select_dtypes("number").drop(columns=["src_ip","dst_ip"], errors="ignore")
X = RobustScaler().fit_transform(feats.fillna(0))
model = IsolationForest(n_estimators=300, contamination=0.02, random_state=42).fit(X)
df["anomaly"] = -model.score_samples(X)
df.sort_values("anomaly", ascending=False).head(100).to_csv("iforest_top.csv", index=False)
print(df["anomaly"].describe().round(4))
PY
python3 iforest.py
```

---

## Feature Engineering from Raw Security Logs

**When to use:** Raw logs are text or mixed-type and need conversion to a numeric matrix before any of the above.

Actions:

1. Convert timestamps to relative intervals: `ts.diff().dt.total_seconds()` — absolute clock time carries no behavioral signal.
2. Encode categorical fields with `pd.get_dummies` (protocol, dst_port bucket, process name) and keep cardinality low.
3. Derive ratio features that expose structure independent of volume: `bytes_out / interval`, `unique_dst / packets`, `failed_auth / total_auth`.
4. Drop columns with >90% constant values and columns with null fraction >50%.
5. Retain the raw log alongside the feature table for every later drill-down.

```bash
cat > features.py <<'PY'
import pandas as pd, numpy as np

df = pd.read_csv("raw_events.csv", parse_dates=["ts"])
df = df.sort_values(["src_ip","ts"])
df["interval"] = df.groupby("src_ip")["ts"].diff().dt.total_seconds().fillna(0).clip(lower=0)
df["bytes_per_interval"] = df["bytes_out"] / df["interval"].replace(0, np.nan)
df["unique_dst_per_pkt"] = df["unique_dst"] / df["packets"].replace(0, np.nan)
df["auth_fail_ratio"] = df["failed_auth"] / df["total_auth"].replace(0, np.nan)
df["interval_cv"] = df.groupby("src_ip")["interval"].transform(lambda s: s.std() / (s.mean() or 1))
df = df.replace([np.inf, -np.inf], np.nan).dropna(axis=1, how="all")
df = df.drop(columns=[c for c in df.columns if df[c].isna().mean() > 0.5])
df = df.loc[:, df.nunique() > 1]
df.to_csv("feats.csv", index=False)
print(df.shape)
PY
python3 features.py
```

---

## Failure Modes and Guardrails

| Symptom | Cause | Corrective action |
|---|---|---|
| Every cluster differs only by transfer size | Scaling skipped | Re-run with `StandardScaler`/`RobustScaler` |
| Results change on every run | `random_state` unset | Set `random_state=42`, `n_init=20` |
| One huge cluster, many singletons | Dominant feature or extreme outliers | Winsorize the top 0.1% quantile before scaling |
| Silhouette ≈ 0 | No cluster structure present | Switch to Isolation Forest scoring |
| Reported anomalies are your own scanners | Baseline includes operator traffic | Remove scanner IPs / time windows before analysis |
| Labels look plausible but do not reproduce | Fit on a different sample slice | Fit scaler + model on the same slice, save both via `joblib` |

Persist the fitted artifacts so findings remain reproducible:

```bash
cat > save_model.py <<'PY'
import joblib, pandas as pd
from sklearn.cluster import KMeans
from sklearn.preprocessing import StandardScaler

df = pd.read_csv("feats.csv")
feats = df.select_dtypes("number").columns.tolist()
sc = StandardScaler().fit(df[feats].fillna(0))
km = KMeans(n_clusters=8, n_init=20, random_state=42).fit(sc.transform(df[feats].fillna(0)))
joblib.dump({"scaler": sc, "kmeans": km, "features": feats}, "unsup_model.joblib")
PY
python3 save_model.py
ls -l unsup_model.joblib
```

Operating constraints: run clustering on owned or explicitly authorized telemetry only; never feed captured credential material or raw PCAP payloads into third-party analysis services; keep the raw log and the feature table together so every cluster label can be traced back to an inspectable event; and treat every output as a lead requiring manual confirmation before it reaches a report.
