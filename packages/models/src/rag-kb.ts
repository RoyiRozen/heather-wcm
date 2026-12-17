import { AmazonKnowledgeBaseRetriever } from '@langchain/aws';
import { getAwsRegion } from '../../common/src/region-config';

export async function retrieveKnowledge(query: string, topK = 3): Promise<string> {
  // Initialize the retriever with your knowledge base ID
  const retriever = new AmazonKnowledgeBaseRetriever({
    knowledgeBaseId: 'Q9POK7AURE',
    region: getAwsRegion(),
    topK,
    clientOptions: {
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
      },
    },
  });

  // Run a retrieval query
  const documents = await retriever._getRelevantDocuments(query);

  // TODO: won't be needed when combine with llmchain(see langchain docs)
  const formattedDocuments = documents.map((doc: { pageContent: string }) => doc.pageContent).join('\n\n---\n\n');

  return formattedDocuments;
}
