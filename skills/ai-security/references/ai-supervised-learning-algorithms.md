# Supervised Learning Field Playbook

## Toolchain Preconditions

**When to use:** Before any model work, confirm the runtime and libraries exist in the target workspace.

Actions:

1. Pin a Python environment (3.9+ required for recent scikit-learn builds).
2. Install the core stack plus gradient-boosting backends.
3. Verify imports before writing any pipeline.
4. Confirm GPU availability only if you intend to use the neural-network baseline.

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install "numpy>=1.24" "pandas>=2.0" "scikit-learn>=1.3" xgboost lightgbm matplotlib joblib
pip install torch --index-url https://download.pytorch.org/whl/cpu
python3 -c "import numpy,pandas,sklearn,xgboost,lightgbm;print(sklearn.__version__, xgboost.__version__, lightgbm.__version__)"
```

| Item | Minimum | Notes |
|---|---|---|
| Python | 3.9 | 3.11+ recommended for scikit-learn 1.4 wheels |
| scikit-learn | 1.3 | `ColumnTransformer`/`Pipeline` API stable from 1.0 |
| xgboost / lightgbm | 2.0 / 4.0 | LightGBM wheels need libgomp on Debian |
| torch | 2.0 | CPU wheel is sufficient for smoke tests |
| RAM | 4 GB | NSL-KDD fits in <200 MB in memory |
| Network egress | required for first dataset pull | Cache the CSVs locally afterwards |

Precondition failure mode: `pip install xgboost` succeeds but `import xgboost` aborts with a `libgomp.so.1` error — install `libgomp1` before blaming the package.

## Dataset Acquisition

**When to use:** You need labeled ground truth to build or validate any classifier. Skip this section if the client already supplied labeled telemetry.

Actions:

1. Create a cache directory that persists across agent sessions.
2. Download NSL-KDD for intrusion detection; keep the original + corrected variants separate.
3. Download the UCI Phishing Websites Features dataset for URL/page classification.
4. Verify row counts and label columns immediately after download; corrupted partial downloads silently poison every later metric.
5. Never overwrite the raw file — keep it read-only and re-derive processed copies.

```bash
mkdir -p data/raw && cd data/raw
wget -q https://raw.githubusercontent.com/defcom17/NSL_KDD/master/KDDTrain+.txt -O nsl_kdd_train.csv
wget -q https://raw.githubusercontent.com/defcom17/NSL_KDD/master/KDDTest+.txt -O nsl_kdd_test.csv
wget -q "https://archive.ics.uci.edu/static/public/379/phishing+websites+features.zip" -O phishing.zip
unzip -o phishing.zip && ls -la
wc -l nsl_kdd_train.csv nsl_kdd_test.csv && head -2 nsl_kdd_train.csv
```

| Dataset | Rows (train/test) | Label column | Task |
|---|---|---|---|
| NSL-KDD | 125,973 / 22,544 | `attack` (+ `difficulty`) | Multiclass intrusion detection |
| Phishing Websites | 11,043 | `Result` (1 = phishing) | Binary classification |

5. Treat `difficulty` as a **holdout splitter**, not a feature — it encodes attack class and leaks the label.

## Preprocessing Pipeline

**When to use:** Apply before every model; raw NSL-KDD cannot be fed to any estimator.

Actions:

1. Strip trailing whitespace from every column and from the label — NSL-KDD files carry a trailing `:`.
2. Split the 41 columns into 38 numeric features, 3 categorical features (`protocol_type`, `service`, `flag`), and 1 label.
3. One-hot encode categoricals, standardize numerics.
4. Use `ColumnTransformer` so encoding is fitted on train only and applied unchanged to test.
5. Fit the whole transformer inside a `Pipeline` — that guarantees no test-set leakage at inference time.
6. Persist the fitted pipeline with joblib; the pentest agent must reproduce the exact transform on live traffic.

```python
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler, OneHotEncoder
from sklearn.impute import SimpleImputer
from sklearn.model_selection import train_test_split

COLS = ["duration","protocol_type","flag","src_bytes","dst_bytes","land","wrong_fragment",
        "urgent","num_outbound_ports","num_src_ports","dest_port","src_port","time",
        "dst_host","src_host","num_compromised","root_shell","su_root_login","num_file_creations",
        "num_shell_cmds","num_accessible_files","num_outbound_cmds","num_root","num_file_transfers",
        "num_pkts","num_ips","num_tcp_opts","wrong_fragment_no","label","difficulty"]
CAT = ["protocol_type","service","flag"]

def load(path):
    df = pd.read_csv(path, names=COLS, header=None, engine="python", skipfooter=1)
    df.columns = [c.strip() for c in df.columns]
    for c in df.columns:
        df[c] = df[c].astype(str).str.strip()
    df["label"] = df["label"].str.rstrip(":").str.replace(".", "attack", regex=False)
    return df

def build_pipeline(X_train, y_train):
    num = [c for c in X_train.columns if c not in CAT and c != "difficulty"]
    pre = ColumnTransformer([
        ("num", Pipeline([("imp", SimpleImputer(strategy="median")),
                          ("sc", StandardScaler())]), num),
        ("cat", Pipeline([("imp", SimpleImputer(strategy="most_frequent")),
                          ("oh", OneHotEncoder(handle_unknown="ignore", sparse_output=False))]), CAT),
    ])
    return pre
```

7. Stratify the split and fix the seed for reproducibility across agent runs.

```python
X = df.drop(columns=["label", "difficulty"])
y = df["label"]
X_train, X_test, y_train, y_test = train_test_split(
    X, y, test_size=0.2, stratify=y, random_state=42)
```

## Evaluation Metrics

**When to use:** Every trained model, every time. A single number is not reportable.

Actions:

1. Compute accuracy, precision, recall, F1, and ROC AUC for classification.
2. Always compute the confusion matrix — accuracy alone hides total failure on the minority attack class.
3. Report ROC AUC only for binary or `ovr` multiclass; a macro-averaged AUC on a 23-class problem is noise.
4. For regression targets, use mean squared error and R².

```python
from sklearn.metrics import (accuracy_score, precision_score, recall_score,
                             f1_score, roc_auc_score, confusion_matrix,
                             mean_squared_error, r2_score)

def report(name, y_test, y_pred, y_proba=None, average="macro"):
    rows = {"model": name,
            "accuracy": round(accuracy_score(y_test, y_pred), 4),
            "precision": round(precision_score(y_test, y_pred, average=average, zero_division=0), 4),
            "recall": round(recall_score(y_test, y_pred, average=average, zero_division=0), 4),
            "f1": round(f1_score(y_test, y_pred, average=average, zero_division=0), 4)}
    if y_proba is not None:
        try:
            rows["roc_auc"] = round(roc_auc_score(y_test, y_proba, multi_class="ovr", average="macro"), 4)
        except ValueError:
            rows["roc_auc"] = None
    return rows, confusion_matrix(y_test, y_pred)
```

| Metric | Answers | Failure it hides |
|---|---|---|
| Accuracy | Overall correctness | Class imbalance; 98% accuracy on 1% attacks is worthless |
| Precision | Of flagged items, how many were real | Alert fatigue from false positives |
| Recall | Of real attacks, how many were found | Missed intrusions |
| F1 | Precision/recall balance | Both of the above |
| ROC AUC | Ranking quality across thresholds | Threshold-independent; still needs a chosen operating point |
| Confusion matrix | Where errors land | Nothing — always print it |

## Linear Regression

**When to use:** You need a numeric prediction from numeric inputs — traffic volume, expected attack count per window, estimated time-to-detection, risk score. Do not use it to label a class without applying an explicit threshold afterward.

Actions:

1. Fit an Ordinary Least Squares model: the line minimizes the sum of squared residuals between observed and predicted values.
2. The one-feature form:

```
y = mx + b
```

3. The multi-feature form:

```
y = w1*x1 + w2*x2 + ... + wn*xn + b
```

4. Train on standardized numeric features only; categorical encoding is optional but must be dense.
5. Read coefficients for interpretation: each weight is the linear effect of one feature.
6. Score with MSE and R², and plot residuals to expose heteroscedasticity.
7. Save coefficients for downstream thresholding.

```python
from sklearn.linear_model import LinearRegression

reg = Pipeline([("pre", pre), ("clf", LinearRegression())])
reg.fit(X_train, y_train_num)
pred = reg.predict(X_test)
print("MSE", mean_squared_error(y_test_num, pred), "R2", r2_score(y_test_num, pred))
print(dict(zip(num, reg.named_steps["clf"].coef_)))
```

Guardrails: the model underfits non-linear relationships, is sensitive to outliers, and cannot classify without a threshold. Winsorize or clip extreme `duration`/`src_bytes` values before fitting.

## Logistic Regression

**When to use:** Binary or multiclass outcome with a probability output you must threshold. Default first model for any labeled security dataset — fast, stable, interpretable, and a defensible baseline.

Actions:

1. Use it for binary intrusion detection (attack vs. normal) and for probabilistic phishing verdicts.
2. Fit with L2 regularization (default `C=1.0`); do not set `penalty=None` on noisy data.
3. Choose `class_weight="balanced"` when the attack class is under 10% of the data.
4. Set the decision threshold from the precision/recall trade-off your engagement needs, not from 0.5.
5. Export coefficients and the intercept for a transparent scoring rule.

```python
from sklearn.linear_model import LogisticRegression

clf = Pipeline([("pre", pre),
                ("clf", LogisticRegression(max_iter=2000, class_weight="balanced"))])
clf.fit(X_train, y_train)
proba = clf.predict_proba(X_test)[:, 1]
pred = (proba >= 0.7).astype(int)
rows, cm = report("logreg", y_test, pred, proba)
print(rows); print(cm)
```

## Decision Tree

**When to use:** You must explain every decision to a client, or the attack pattern is rule-shaped (a single feature threshold splits benign from malicious). Interpretability is the point.

Actions:

1. Cap `max_depth` (3–8) to prevent memorization of training noise.
2. Require `min_samples_leaf >= 10` on real-world traffic.
3. Print the tree in text form to extract human-readable detection rules.
4. Export the rules as a signature list for the scanner.

```python
from sklearn.tree import DecisionTreeClassifier, export_text

tree = Pipeline([("pre", pre),
                 ("clf", DecisionTreeClassifier(max_depth=6, min_samples_leaf=10,
                                               class_weight="balanced", random_state=42))])
tree.fit(X_train, y_train)
print(export_text(tree.named_steps["clf"].feature_names_in_, tree.named_steps["clf"]))
```

5. Extract the rule set to a file for the scanner:

```bash
python3 -c "
from sklearn.tree import export_text
import joblib,sys
m=joblib.load('models/tree.pkl')
open('rules/tree_rules.txt','w').write(export_text(m.named_steps['clf'].feature_names_in_, m.named_steps['clf']))
"
```

## Random Forest

**When to use:** Default for tabular network/malware features where accuracy matters more than interpretability and you have no time to tune. Bagging of decision trees reduces overfitting and variance.

Actions:

1. Set `n_estimators=300`, `max_depth=None`, `min_samples_leaf=1` as the starting point.
2. Use `oob_score=True` for a free internal validation estimate.
3. Read `feature_importances_` to rank indicators for downstream rule extraction.
4. Persist the full pipeline.

```python
from sklearn.ensemble import RandomForestClassifier

rf = Pipeline([("pre", pre),
               ("clf", RandomForestClassifier(n_estimators=300, oob_score=True,
                                             class_weight="balanced_subsample",
                                             n_jobs=-1, random_state=42))])
rf.fit(X_train, y_train)
print("OOB", rf.named_steps["clf"].oob_score_)
```

## Support Vector Machine

**When to use:** Medium-sized clean dataset with a clear margin, or high-dimensional sparse features (e.g. TF-IDF over HTTP payloads or URLs). Linear SVM for text-scale data; RBF kernel for smaller tables.

Actions:

1. Always scale with `StandardScaler` — SVM is distance-based and unscaled features break it.
2. Use `LinearSVC` for sparse text features; use `SVC(kernel="rbf")` only under ~50k rows.
3. Set `class_weight="balanced"` for imbalanced intrusion labels.
4. Tune `C` and `gamma` with a small grid search and `StratifiedKFold`.

```python
from sklearn.svm import SVC
from sklearn.model_selection import GridSearchCV
from sklearn.model_selection import StratifiedKFold

svm = Pipeline([("pre", pre),
                ("clf", SVC(kernel="rbf", probability=True, class_weight="balanced"))])
grid = GridSearchCV(svm, {"clf__C": [1, 10, 100], "clf__gamma": ["scale", 0.01, 0.1]},
                    cv=StratifiedKFold(5, shuffle=True, random_state=42), n_jobs=-1)
grid.fit(X_train, y_train)
print(grid.best_params_, grid.best_score_)
```

## Naive Bayes

**When to use:** Fast, extremely low-data or text-classification tasks — spam filtering, URL lexical features, first-pass phishing triage. Assumption: features are independent given the class.

Actions:

1. Use `MultinomialNB` for count features (word/character n-grams), `GaussianNB` for continuous features, `BernoulliNB` for binary indicators.
2. Set `alpha=1.0` (Laplace) to avoid zero-probability failures on unseen tokens.
3. Treat it as the minimum viable baseline: if GaussianNB scores near zero, suspect a data pipeline bug before suspecting the model.

```python
from sklearn.naive_bayes import GaussianNB, MultinomialNB

nb = Pipeline([("pre", pre), ("clf", GaussianNB())])
nb.fit(X_train, y_train)
rows, cm = report("gnb", y_test, nb.predict(X_test), nb.predict_proba(X_test)[:, 1])
print(rows)
```

## k-Nearest Neighbors

**When to use:** Small-to-medium dataset where similar cases share a label, and you want a non-parametric baseline with no training phase. Distance-based, so scaling is mandatory.

Actions:

1. Scale numeric features; weight features by importance if available.
2. Use `weights="distance"` to stop far neighbors from voting.
3. Set `n_jobs=-1` for parallel neighbor search.
4. Watch inference cost: k-NN has no training step, so prediction is O(n) per sample — fine offline, poor for a live inline detector.

```python
from sklearn.neighbors import KNeighborsClassifier

knn = Pipeline([("pre", pre),
                ("clf", KNeighborsClassifier(n_neighbors=5, weights="distance", n_jobs=-1))])
knn.fit(X_train, y_train)
rows, cm = report("knn", y_test, knn.predict(X_test), knn.predict_proba(X_test)[:, 1])
print(rows)
```

## Gradient Boosting Machines

**When to use:** Highest tabular accuracy needed — malware family classification, phishing-site detection, traffic anomaly scoring. Sequentially adds weak learners (typically depth-limited trees) to correct prior errors.

Actions:

1. Start with XGBoost; switch to LightGBM for large datasets or categorical-heavy features.
2. Keep `max_depth` at 3–6 and `n_estimators` at 300–1000 with early stopping.
3. Use `scale_pos_weight` or `is_unbalance` for imbalanced attack labels.
4. Evaluate with SHAP to explain individual detections back to the operator.
5. Record the feature ranking; the top features become candidate detection signatures.

```python
import xgboost as xgb
from sklearn.model_selection import train_test_split as split

Xtr, Xva, ytr, yva = split(X_train, y_train, test_size=0.15, stratify=y_train, random_state=42)
xgb_model = xgb.XGBClassifier(n_estimators=800, max_depth=5, learning_rate=0.1,
                              subsample=0.8, colsample_bytree=0.8,
                              scale_pos_weight=(ytr == 0).sum() / (ytr == 1).sum(),
                              eval_metric="logloss", tree_method="hist",
                              early_stopping_rounds=50, random_state=42)
xgb_model.fit(Xtr, ytr, eval_set=[(Xva, yva)], verbose=False)
print("best_iter", xgb_model.best_iteration)
```

```bash
pip install shap
python3 -c "
import shap, xgboost, joblib
m = joblib.load('models/xgb.pkl')
shap.save('reports/shap_values.npy', shap.TreeExplainer(m).shap_values(m.get_booster().get_dmatrix(X_test)))
print('wrote reports/shap_values.npy')
"
```

## Neural Network Baseline

**When to use:** Only after classical baselines are exhausted and the data is large (>100k rows) or the features are images/sequences. Marginal gain over gradient boosting on tabular data rarely justifies the operational cost.

Actions:

1. Use PyTorch; standardize inputs; use BCE/CE loss with `pos_weight` for imbalance.
2. Train with Adam, `lr=1e-3`, batch 64–256, 10–30 epochs, early stopping on validation loss.
3. Save the checkpoint plus the exact preprocessing state — both are required for inference.

```python
import torch, torch.nn as nn
net = nn.Sequential(nn.Linear(n_features, 64), nn.ReLU(), nn.Dropout(0.2), nn.Linear(64, 2))
opt = torch.optim.Adam(net.parameters(), lr=1e-3)
crit = nn.CrossEntropyLoss(weight=torch.tensor([1.0, 5.0]))
```

## Ensemble Selection

**When to use:** After individual models are trained and validated, when you need the best aggregate accuracy without retraining from scratch.

Actions:

1. Train diverse base models (logistic, random forest, XGBoost, k-NN) on the same folds.
2. Stack them with out-of-fold predictions to avoid leakage.
3. Compare the stack against the single best base model; keep the stack only if it wins on held-out data.
4. Or use soft/hard voting for a cheaper, more robust combination.

```python
from sklearn.ensemble import StackingClassifier, VotingClassifier

stack = StackingClassifier(
    estimators=[("lr", LogisticRegression(max_iter=2000)),
                ("rf", RandomForestClassifier(n_estimators=300, n_jobs=-1)),
                ("xgb", xgb.XGBClassifier(n_estimators=400, max_depth=5))],
    final_estimator=LogisticRegression(max_iter=2000), cv=5)
stack.fit(X_train, y_train)
```

| Combination | Mechanism | Use when |
|---|---|---|
| Soft voting | Averages predicted probabilities | Base models share scale; you want stability |
| Hard voting | Majority class vote | Models are weak and cheap; probability quality irrelevant |
| Stacking | Meta-learner on OOF predictions | You have time for a nested CV run and want maximum accuracy |
| Bagging (RF) | Bootstrap-averaged trees | Single model family, variance reduction |
| Boosting (GBM) | Sequential residual fitting | Highest accuracy, interpretability via SHAP |

## Model Selection Table

**When to use:** Picking the first model to try, or explaining the choice in a report.

| Task | First choice | Alternative | Avoid when |
|---|---|---|---|
| Binary intrusion detection | Logistic Regression | XGBoost | Classes < 100 positives |
| Multiclass attack class | XGBoost / Random Forest | SVM (RBF) | Dataset > 1M rows |
| Phishing URL/page detection | XGBoost | Random Forest | Feature set is sparse text → use linear SVM |
| Malware family classification | Random Forest | XGBoost | Labels noisy/ambiguous |
| Numeric prediction (volume, risk score) | Linear Regression | Gradient Boosting Regressor | Target is categorical |
| Explainable rules for a client | Decision Tree (depth ≤ 6) | Logistic Regression | Need max accuracy |
| Huge dataset, fast training | LightGBM | XGBoost (`hist`) | Small data (<10k rows) |

## Operational Pitfalls

**When to use:** Whenever a result looks wrong, or before reporting any metric to a client.

Actions:

1. Check for label leakage — `difficulty` in NSL-KDD is a splitter, not a feature.
2. Confirm the scaler was fitted on train only; a pipeline fit on the full set inflates AUC by several points.
3. Check class balance before trusting accuracy; print `y.value_counts()`.
4. Watch for train/test duplicates in NSL-KDD — near-duplicate records inflate all scores.
5. Persist every artifact together: model, encoder/scaler, feature order, label map, threshold.

```python
import joblib, json
joblib.dump({"pipe": stack, "features": list(X_train.columns),
             "threshold": 0.7}, "models/final.pkl")
json.dump({"labels": list(map(str, stack.classes_))}, "models/labels.json")
```

6. Validate the saved artifact by reloading it and predicting on a fresh sample before declaring success.

```bash
python3 -c "
import joblib; m=joblib.load('models/final.pkl'); print('classes', m['pipe'].classes_); print('features', len(m['features']))
"
ls -la models/ && sha256sum models/final.pkl
```
