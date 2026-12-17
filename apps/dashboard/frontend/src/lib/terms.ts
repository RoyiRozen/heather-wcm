export const APP_TERMS_VERSION = '2026-04-18';
export const CHAT_TERMS_STORAGE_KEY = 'medcomm_chat_terms_acceptance';
export const TERMS_OF_USE_TITLE = 'Terms of Use';

export const TERMS_OF_USE = `MedComm Consult - Terms of Use & Data Privacy Policy
Effective Date: February 2026
Operator: Royi Rozen ("Operator," "we," "us," or "our")
Contact: rr789@cornell.edu

MedComm Consult (the "Service") is currently operated for research and evaluation purposes to understand how system-generated medical communication can be improved. By accessing or using the Service, you ("User") agree to be bound by these Terms of Use & Data Privacy Policy ("Terms"). If you do not agree, do not use the Service.

1) Sources of Data We Collect
We collect data exclusively from information that you actively submit through the MedComm Consult playground interface. We do not collect data passively through site analytics, behavioral tracking, or background monitoring of your browsing activity.

Specifically, we collect the following categories of reported data that you provide within the playground:
- Messages, prompts, and queries you type into the Service.
- Responses, selections, and edits you make to system-generated communication drafts.
- Feedback, corrections, and annotations you submit on wording, clarity, tone, or structure.
- The professional role you select when setting up your account (e.g., Physician, Care Manager, Resident, Other).
- Any other information you voluntarily enter or submit through the playground interface.

All data collected originates solely from content and responses that you explicitly submit.

2) How We Use Your Information
Submitted data is used exclusively for internal research and development purposes. Specifically:

Ground truth construction: Your submitted responses and edits serve as labeled ground-truth examples used to benchmark and evaluate the quality of system-generated medical communications.

Evaluation and accuracy measurement (LLM-as-a-Judge): We use submitted data to run structured evaluations of our language model modules. This includes automated evaluation pipelines in which a large language model (LLM) acts as a judge to score and assess the accuracy, relevance, and quality of system outputs against the ground-truth data derived from user submissions.

Supervised training (current and future): Submitted data may be used, in de-identified or derived form, as training signal for supervised fine-tuning of language models. This includes use in future model training runs intended to improve the clinical communication capabilities of the system.

Internal development and iteration: Aggregated findings from evaluations and training runs are used by the internal research team to identify model weaknesses, guide development priorities, and refine the Service.

Your submitted data will not be used for advertising, marketing, or any commercial purpose unrelated to the development of the MedComm Consult system.

3) Disclosure of Information
We do not sell your personal information. Your submitted data is strictly confidential and will not be shared with, disclosed to, or made accessible to any external party. Access to your data is limited exclusively to the internal MedComm Consult research team directly involved in the development and evaluation of the Service.

We will not disclose your information to third-party vendors, partners, academic institutions, or the public, except in the following narrow circumstances:

(a) Legal and Safety Disclosures: We may disclose your information if required by applicable law, court order, or valid legal process, or if disclosure is necessary to protect the rights, property, or safety of the Operator, users, or the public.

(b) Business Transfer: In the event the research project is transferred to a successor entity or company (including one founded or co-founded by Royi Rozen), de-identified and derived data may be transferred for the same internal development purposes. Notice will be provided where required by law.

(c) With Your Explicit Consent: We may share your information for any other purpose only with your prior written consent.

4) Data Retention
Submitted data is retained on secure, access-controlled cloud servers for the duration necessary to fulfill the research and evaluation purposes described in these Terms.

Cloud hosting: All submitted data is stored on cloud infrastructure and is not retained on local devices or personal machines.

Access control: Access to stored data is restricted to authorized members of the internal research team via role-based access controls.

Authentication and credential security: Access to the data environment is protected by authentication requirements, including the use of secret keys and credentials managed in accordance with standard security practices.

Submitted playground data is retained for as long as it is actively needed for ground-truth construction, evaluation runs, or model training, and will be deleted or anonymized when no longer needed.

De-identified and derived data may be retained indefinitely once incorporated into datasets or model parameters, and it may not be technically feasible to isolate or remove individual contributions.

5) AI Training - Permitted and Prohibited Uses

(a) Data Eligible for AI Training: By using the Service, you grant the Operator permission to de-identify system communication content and use the resulting de-identified and derived versions (including labeled examples, evaluation datasets, and model features) for research purposes, including training, fine-tuning, testing, and evaluating AI/ML models.

(b) Data Excluded from AI Training: Your name, email address, demographic details, or other direct personal identifiers will not be used for AI training. If identifying information appears inside a submitted message, we will take reasonable steps to remove or mask it prior to any training use.

(c) Irreversibility: Once content is incorporated into de-identified datasets or model parameters, it may not be technically feasible to extract, isolate, or delete that contribution.

6) Privacy Safeguards
We implement reasonable administrative, technical, and physical safeguards designed to protect your information, including:
- Minimizing the collection of directly identifiable data where feasible.
- Applying de-identification procedures before any data is used for AI training.
- Prohibiting the intentional re-identification of de-identified data, except as required by law.
- Maintaining audit trails of data provenance and processing activities.

No security system is impenetrable. We cannot guarantee absolute security and are not responsible for unauthorized access beyond our reasonable control.

7) Children's Data
The Service is not directed to individuals under 18. If we learn we have collected personal information from a minor without parental consent, we will promptly delete it. Contact rr789@cornell.edu if you believe this has occurred.

8) Your Rights and Choices
Depending on your jurisdiction, you may have rights to access, correct, delete, or opt out of certain uses of your personal information. To exercise these rights, contact rr789@cornell.edu. These rights do not extend to de-identified or derived data.

9) Modifications to These Terms
We may modify these Terms at any time. Material changes will be reflected by updating the Effective Date. Continued use constitutes acceptance.

10) Governing Law & Dispute Resolution
These Terms are governed by the laws of the State of New York. Disputes shall be subject to the exclusive jurisdiction of state and federal courts in New York County, New York.

11) Contact
Questions or data rights requests: rr789@cornell.edu

By accessing or using the Service, you acknowledge that you have read, understood, and agree to be bound by these Terms of Use & Data Privacy Policy.`;

export interface StoredTermsAcceptance {
  acceptedAt: string;
  version: string;
}
